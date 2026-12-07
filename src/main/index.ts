// Orbyte main process: lifecycle, protocol, window, IPC wiring.
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { AppError } from './errors';
import { DIGEST_BUDGET, DIGEST_BUDGET_ANTIGRAVITY } from '../shared/schemas/context';
import { MAX_PROJECTS } from '../shared/schemas/projects';
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, Notification, protocol, safeStorage, session, shell, utilityProcess } from 'electron';
import { CHANNELS } from '../shared/ipc/channels';
import type { Settings } from '../shared/schemas/app';
import { createRouter, originOf, type Handlers } from './ipc/router';
import { isTrustedSender } from './ipc/trust';
import { openDatabase, scrubBackups, type OpenResult } from './persistence/db';
import { createAppProtocolHandler } from './protocol';
import { log, redactor } from './redact';
import { checkForUpdate } from './update-check';
import { readFile, writeFile } from 'node:fs/promises';
import { createSecretsService } from './secrets';
import { createGithubAuth } from './github/auth';
import { createNotion } from './notion/notion';
import { listRepos } from './github/pulls';
import { cloneRepo } from './git';
import { createProviderRegistry } from './providers/registry';
import { providerHandlers } from './providers/handlers';
import { diagramContext } from './agent/diagram-hint';
import { createRecorder } from './agent/recorder';
import { createCheckpointStore } from './patch/checkpoints';
import { createApprovalBroker } from './agent/runtime';
import { agentHandlers, taskListHandlers } from './agent/handlers';
import { previewHandlers } from './preview';
import { proofHandlers } from './proof';
import { createProofHistory } from './proof-history';
import { createLiveChrome } from './live-chrome';
import { createWebBrowser, type WebBrowser } from './browser';
import { createProjectContext, type ProjectContext } from './project-context';
import { createPreviewMcp } from './preview-mcp';
import { createLimiter } from './limiter';
import { createProjectRegistry, DEFAULT_PROJECT_ID, scopedHandlers } from './project-registry';
import { discoverSkills } from './skills/discover';
import { discoverClaudeConfig, readClaudeItem, writeClaudeItem, createClaudeItem } from './skills/claude-config';
import { readAgyQuota } from './providers/agy-usage';
import { readClaudeQuota } from './providers/claude-usage';
import { createSkills, skillsHandlers } from './skills/installer';
import { createTaskRunner, taskRunHandlers, type TaskRunnerDeps } from './agent/tasks';
import { purgeAttachments } from './agent/attachments';
import { createMissionService, type MissionService } from './mission/service';
import { createWorkspace } from './workspace';
import { createWorkspacePolicy, openWorkspaceRoot } from './fs-policy';
import { createContextService } from './context/service';
import { contextHandlers, CONTEXT_KEYS } from './context/handlers';
import { createAutoDraftGate, DRAFT_PROMPT } from './context/draft';

const autoDraftGate = createAutoDraftGate();
import { createHookManager } from './context/hooks';
import { modelClientFor } from './providers/clients';
import { createDraftService, type DraftService } from './scm-draft';
import { createSettingsService } from './settings';
import { terminalHandlers } from './pty';
import { createVoice, voiceHandlers } from './voice';
import { createExternalBrowser } from './external-browser';
import { VoiceProgress } from '../shared/schemas/voice';
import { workspaceHandlers } from './workspace-session';
import { allowedOrigins, APP_ORIGIN, createWindowOptions, devCsp, hardenSession, hardenWebContents, loopbackOrigin, windowColors } from './window';

const isDevBuild = import.meta.env.DEV;
const devServerUrl = isDevBuild ? process.env['ELECTRON_RENDERER_URL'] : undefined; // loopback only: see loopbackOrigin
const ALLOWED = allowedOrigins(isDevBuild, devServerUrl);

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

// Test isolation for E2E runs (`electron .`); ignored in packaged builds.
const userDataOverride = app.isPackaged ? undefined : process.env['ORBYTE_USER_DATA_DIR'];
if (userDataOverride) app.setPath('userData', resolve(userDataOverride));

let attention = { waiting: 0, done: 0, failed: 0 };
let mainWindow: BrowserWindow | null = null;
/** The Browser tab's tabs (created in start()); read by the app-wide hardening so its views are not locked to the app origin. */
let webBrowser: WebBrowser | null = null;
let startupMs: number | null = null;
const projects = createProjectRegistry();
const missionServices = new Map<string, MissionService>();
const scmDrafts = new Map<string, DraftService>();
/** App-wide caps across projects (docs/PLAN_VOICE_BROWSER_PROJECTS.md): agent runs queue, terminals are refused. */
const agentSlots = createLimiter(3);
const MAX_TOTAL_TERMINALS = 6;
let nextTerminalId = 1;
const WORKSPACE_KEYS = ['workspace:open', 'workspace:current', 'workspace:list', 'workspace:read', 'workspace:write', 'workspace:mkdir', 'workspace:rename', 'workspace:delete', 'workspace:reveal', 'workspace:files', 'workspace:search', 'git:status', 'git:diff', 'git:stage', 'git:unstage', 'git:commit', 'git:info', 'git:branches', 'git:checkout', 'git:createBranch', 'git:fetch', 'git:pull', 'git:push', 'github:publishCheck', 'github:publish', 'github:pulls', 'github:issues', 'github:createPull', 'git:discard', 'git:amend', 'git:undoCommit', 'git:log', 'git:show', 'git:stashList', 'git:stashPush', 'git:stashPop', 'git:stashDrop', 'git:resolveConflict'] as const;
let skillContext: ((prompt: string) => Promise<{ lines: string[]; names: string[] }>) | null = null;

function applyTheme(theme: Settings['theme']): void {
  nativeTheme.themeSource = theme;
  const win = mainWindow;
  if (win && !win.isDestroyed() && process.platform === 'win32') {
    const c = windowColors(nativeTheme.shouldUseDarkColors);
    win.setBackgroundColor(c.background);
    win.setTitleBarOverlay({ color: '#00000000', symbolColor: c.symbol, height: 42 });
  }
}

function createMainWindow(): BrowserWindow {
  // Hardening is applied app-wide in 'web-contents-created'.
  const win = new BrowserWindow(createWindowOptions(join(__dirname, '../preload/index.cjs'), nativeTheme.shouldUseDarkColors));
  // The native menu is hidden, so bind zoom ourselves: Ctrl+= / Ctrl++ in, Ctrl+- out, Ctrl+0 reset.
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !(input.control || input.meta) || input.alt) return;
    const wc = win.webContents;
    const k = input.key;
    if (k === '=' || k === '+') wc.setZoomLevel(Math.min(wc.getZoomLevel() + 0.5, 5));
    else if (k === '-' || k === '_') wc.setZoomLevel(Math.max(wc.getZoomLevel() - 0.5, -3));
    else if (k === '0') wc.setZoomLevel(0);
    else return;
    event.preventDefault();
  });
  win.once('ready-to-show', () => {
    startupMs = Math.round(process.uptime() * 1000);
    log('info', `startup: window ready in ${startupMs} ms`);
    win.show();
  });
  win.on('closed', () => {
    mainWindow = null;
    for (const c of projects.list()) void c.terminals.killAll();
  });
  void win.loadURL(loopbackOrigin(devServerUrl) ? devServerUrl! : `${APP_ORIGIN}/index.html`);
  return win;
}

function start(store: OpenResult): void {
  // In safe mode the DB is read-only (or null) and the router blocks every write channel.
  const settings = createSettingsService(store.db);
  // The renderer may ask to save or delete a secret; a native main-process dialog makes the user approve it.
  const confirmSecret = async (action: 'store' | 'delete', label: string): Promise<boolean> => {
    if (!mainWindow) return false;
    const r = await dialog.showMessageBox(mainWindow, {
      type: 'question',
      buttons: [action === 'store' ? 'Save secret' : 'Delete secret', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      message: action === 'store' ? 'Save this secret in Orbyte?' : 'Delete this secret from Orbyte?',
      detail: `Label: ${label}`, // plain text; the label is renderer-supplied and Zod-bounded
    });
    return r.response === 0;
  };
  const secrets = createSecretsService(store.db, safeStorage, redactor, confirmSecret, Date.now, (id) =>
    scrubBackups(join(app.getPath('userData'), 'backups'), id),
  );
  const github = createGithubAuth({
    secrets,
    redactor,
    clientId: () => settings.get().githubClientId || process.env.ORBYTE_GITHUB_CLIENT_ID,
    fetch: (url, init) => fetch(url, init),
    openUrl: (url) => shell.openExternal(url),
  });
  // Optional Notion to-do sync: the only host it can reach is api.notion.com, and redirects are refused.
  const notion = createNotion({ secrets, redactor, fetch: (url, init) => fetch(url, init) });
  const providers = createProviderRegistry(store.db, (id) => secrets.list().some((s) => s.id === id));
  // Flight Recorder: work left open by a previous run is recorded as interrupted, never resumed.
  // In safe mode the (read-only) DB still serves history reads; recovery waits for a normal start.
  const recorder = createRecorder(store.db, { redactor });
  const contextService = createContextService({ db: store.db, redactor });
  const proofHistory = createProofHistory(store.db);
  const approvals = createApprovalBroker();
  if (!store.safeMode) try {
    const rec = recorder.recover();
    if (rec.tasks || rec.patches) log('info', `recovered ${rec.tasks} interrupted task(s), expired ${rec.patches} patch(es)`);
  } catch (err) {
    log('warn', `flight recorder recovery failed: ${String(err)}`);
  }
  // Secrets saved in earlier runs are redacted from terminal output from startup, not only after a reveal.
  void secrets.registerAll().catch((err: unknown) => log('warn', `secret registration failed: ${String(err)}`));
  // The renderer gets the reason without local paths; the full text stays in the main log.
  const publicReason = store.safeModeReason && redactor.redact(store.safeModeReason).replaceAll(app.getPath('userData'), '<userData>');
  // Dev/E2E only: open this folder instead of showing the picker. Ignored in packaged builds.
  const e2eWorkspace = app.isPackaged ? undefined : process.env['ORBYTE_E2E_WORKSPACE'];
  const pickFolder = async (): Promise<string | null> => {
    if (e2eWorkspace) return resolve(e2eWorkspace);
    if (!mainWindow) return null;
    const r = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
    return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
  };

  const workerDeps = new Map<string, Omit<TaskRunnerDeps, 'workspace'>>();
  const makeProject = (id: string): ProjectContext => {
  // Loopback MCP server for this project's preview tools; only offered to the agent while the preview is running.
  // Act mode: the Claude CLI asks here before every edit or command it was not auto-allowed. Native dialog, main process only.
  const approveAgentAction = async (toolName: string, input: unknown): Promise<boolean> => {
    if (!mainWindow) return false;
    let shown: string;
    try {
      shown = JSON.stringify(input, null, 1) ?? '';
    } catch {
      shown = '(unreadable input)';
    }
    shown = shown.replace(/[ --]/g, '');
    if (shown.length > 1500) shown = `${shown.slice(0, 1500)}
… (${shown.length - 1500} more characters)`;
    const r = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      buttons: ['Allow once', 'Deny'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      message: 'Let the agent do this?',
      detail: `Tool: ${toolName.slice(0, 100)}
${shown}

Allowing runs it on this computer. A worktree is not a sandbox: a command can still reach the network and files outside the project.`,
    });
    return r.response === 0;
  };
  const previewMcp = createPreviewMcp({ tools: () => ctx.preview, canWrite: () => !store.safeMode, readPage: (u) => externalBrowser.read(u), approve: approveAgentAction, boards: () => ctx.workspace.workspace() });
  const runnerDeps: Omit<TaskRunnerDeps, 'workspace'> = {
      attachmentsDir: join(app.getPath('userData'), 'attachments'),
      limiter: agentSlots,
      checkpoints: createCheckpointStore(store.db),
      recorder,
      broker: approvals,
      provider: (id) => providers.get(id),
      clientFor: (p, c) => modelClientFor(p, { reveal: (sid) => secrets.reveal(sid), ...c, mcpConfig: async () => previewMcp.config() }),
      confirmWorkspace: async (root) => {
        if (!mainWindow) return false;
        if (!app.isPackaged && process.env['ORBYTE_E2E_WORKSPACE']) return true; // E2E only; ignored in packaged builds
        const r = await dialog.showMessageBox(mainWindow, {
          type: 'question',
          buttons: ['Run agent here', 'Cancel'],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
          message: 'Run an agent in this folder?',
          detail: `${root}

The agent may read files here and propose changes. Each change still needs your approval; commands, network and publishing are never covered by it.`,
        });
        return r.response === 0;
      },
      onProgress: (e) => mainWindow?.webContents.send('tasks:progress', e),
      onUsage: (u) => mainWindow?.webContents.send('tasks:usage', u),
      onTaskEnd: (e) => {
        mainWindow?.webContents.send('projects:changed', { at: Date.now() });
        // Only when the user is elsewhere; text is built from fixed strings, never from model output.
        if (!mainWindow || mainWindow.isFocused() || !Notification.isSupported()) return;
        if (e.status !== 'completed' && e.status !== 'failed') return;
        new Notification({ title: 'Orbyte', body: e.status === 'completed' ? 'An agent run finished.' : 'An agent run failed.' }).show();
      },
      skillContext: async (prompt) => {
        const skills = skillContext ? await skillContext(prompt) : { lines: [], names: [] };
        const diagram = diagramContext(prompt);
        return { lines: [...skills.lines, ...diagram.lines], names: [...skills.names, ...diagram.names] };
      },
      context: (w, o) => contextService.buildInjection(w, o),
      writeHandoff: (w, t) => contextService.handoffWrite(w, t),
      // First run in a folder without project memory: create PROJECT.md and STATE.md (Orbyte's own setup templates) so every provider shares them.
      ensureMemory: async (w) => {
        if ((await contextService.status(w)).mode !== 'none') return;
        const { proposals } = await contextService.init(w, { seedFromExisting: true });
        for (const p of proposals) await contextService.decide(w, { proposalId: p.id, decision: 'approve' });
      },
      observe: (w, f, id) => contextService.observe(w, f, id),
      // OUC-3 (Q4 c): automatic memory draft after a completed run that changed files. One CLI turn, gated and spaced; the result is only a pending proposal.
      autoDraft: (w, e) => {
        void (async () => {
          if (!settings.get().autoDraft || (await contextService.status(w)).mode !== 'on') return;
          const pending = (await contextService.proposals(w)).some((p) => p.file === 'STATE.md' && p.state === 'pending');
          if (!autoDraftGate.enter(w.root, e.prompt, pending)) return;
          try {
            const t = await ctx.runner.start({ providerId: e.providerId, prompt: DRAFT_PROMPT });
            await ctx.runner.settled(t.id);
            const ev = recorder.events(t.id).filter((x) => x.type === 'model.response').pop();
            const msg = (JSON.parse(ev?.redactedPayloadJson ?? '{}') as { message?: string }).message;
            if (msg) await contextService.draftFromReply(w, msg);
          } catch (err) {
            console.warn('[orbyte] automatic memory draft skipped:', err instanceof Error ? err.message : String(err));
          } finally {
            autoDraftGate.done(w.root);
          }
        })();
      },
    };
  workerDeps.set(id, runnerDeps);
  const ctx: ProjectContext = createProjectContext({
    id,
    confirmOrigin: async (origin) => {
      if (!mainWindow) return false;
      const r = await dialog.showMessageBox(mainWindow, { type: 'question', buttons: ['Open in preview', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true, message: 'Open a server Orbyte did not start?', detail: `${origin}

The preview will load this local server in an isolated window. Its pages are untrusted and it can only reach this origin. This approval lasts until Orbyte quits.` });
      return r.response === 0;
    },
    redactor,
    workspace: [
      (m) => log('warn', m),
      (abs) => shell.trashItem(abs),
      () => mainWindow?.webContents.send('workspace:changed', { at: Date.now(), projectId: id }),
      (abs) => shell.showItemInFolder(abs),
      async (message, detail) => {
        if (!mainWindow) return false;
        const r = await dialog.showMessageBox(mainWindow, { type: 'warning', buttons: ['Discard', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true, message: message.slice(0, 120), detail: detail.slice(0, 600) });
        return r.response === 0;
      },
      {
        login: () => github.state().login,
        token: () => github.token(),
        fetch: (url, init) => fetch(url, init),
        confirm: async (message, detail) => {
          if (!mainWindow) return false;
          if (!app.isPackaged && process.env['ORBYTE_E2E_WORKSPACE']) return true; // E2E only; ignored in packaged builds
          const r = await dialog.showMessageBox(mainWindow, { type: 'question', buttons: ['Create and push', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true, message: message.slice(0, 160), detail: detail.slice(0, 600) });
          return r.response === 0;
        },
      },
    ],
    terminals: {
      nextId: () => nextTerminalId++,
      canCreate: () => projects.list().reduce((n, c) => n + c.terminals.count, 0) < MAX_TOTAL_TERMINALS,
      sink: {
        data: (e) => mainWindow?.webContents.send('terminal:data', e),
        exit: (e) => mainWindow?.webContents.send('terminal:exit', e),
      },
    },
    runner: runnerDeps,
    proofHistory,
  });
  return ctx;
  };
  const project = makeProject(DEFAULT_PROJECT_ID);
  void purgeAttachments(join(app.getPath('userData'), 'attachments'));
  const hookManager = createHookManager({ settingsPath: join(homedir(), '.claude', 'settings.json'), dataDir: join(app.getPath('userData'), 'hooks') });
  const { workspace } = project;
  projects.add(project);
  let nextProject = 1;
  // Restart restores the open folders (Drift parity): their roots are kept in userData/open-projects.json, written when
  // the list changes and read once here. A folder that no longer exists is skipped. E2E runs start clean.
  const openProjectsFile = join(app.getPath('userData'), 'open-projects.json');
  let savedRoots = '';
  const saveOpenProjects = () => {
    const roots = JSON.stringify(projects.list().map((c) => c.workspace.root()).filter((r): r is string => !!r));
    if (roots === savedRoots) return;
    savedRoots = roots;
    void writeFile(openProjectsFile, roots, 'utf8').catch(() => undefined);
  };
  const restored = (async () => {
    if (!app.isPackaged && process.env['ORBYTE_E2E_WORKSPACE']) return;
    let roots: unknown;
    try {
      roots = JSON.parse(await readFile(openProjectsFile, 'utf8'));
    } catch {
      return;
    }
    if (!Array.isArray(roots)) return;
    let first = true;
    for (const root of roots.filter((r): r is string => typeof r === 'string').slice(0, MAX_PROJECTS)) {
      const c = first ? project : makeProject(`p${nextProject++}`);
      try {
        await c.workspace.open(async () => root);
        if (!c.workspace.root()) throw new Error('not opened');
        if (!first) projects.add(c);
        first = false;
      } catch {
        if (!first) await c.shutdown().catch(() => undefined);
      }
    }
    savedRoots = JSON.stringify(projects.list().map((c) => c.workspace.root()).filter(Boolean));
    mainWindow?.webContents.send('projects:changed', { at: Date.now() });
  })();
  const SKILL_VERB = { install: 'Install', update: 'Update', enable: 'Enable', rollback: 'Roll back', uninstall: 'Uninstall' } as const;
  const skills = createSkills({
    workspaceRoot: () => workspace.workspace()?.root ?? null,
    machineDir: join(app.getPath('userData'), 'skills'),
    confirm: async (action, detail) => {
      if (!mainWindow) return false;
      if (!app.isPackaged && process.env['ORBYTE_E2E_WORKSPACE']) return true; // E2E only; ignored in packaged builds
      const r = await dialog.showMessageBox(mainWindow, {
        type: action === 'uninstall' ? 'warning' : 'question',
        buttons: [SKILL_VERB[action], 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        message: `${SKILL_VERB[action]} this skill?`,
        detail: `${detail}\n\nSkill content comes from the internet and is untrusted. Orbyte never runs it and it grants no permissions.`,
      });
      return r.response === 0;
    },
  });
  skillContext = skills.context;
  const voice = createVoice({
    dir: join(app.getPath('userData'), 'voice-models'),
    emit: (t) => mainWindow?.webContents.send('voice:text', t),
    emitProgress: (p) => {
      const v = VoiceProgress.safeParse(p);
      if (v.success) mainWindow?.webContents.send('voice:progress', v.data);
    },
    spawnWorker: () => {
      const c = utilityProcess.fork(join(__dirname, 'voice-worker.js'), [], { serviceName: 'orbyte-voice', stdio: 'ignore' });
      return { postMessage: (m) => c.postMessage(m), on: (e: string, cb: (m: never) => void) => void c.on(e as 'message', cb as never), kill: () => void c.kill() };
    },
  });
  app.on('will-quit', () => voice.dispose());
  // Headless Chrome page reader. Each new non-loopback origin needs a native main-process approval (a compromised renderer cannot click it).
  const confirmSite = async (origin: string): Promise<boolean> => {
    {
      if (!mainWindow) return false;
      const r = await dialog.showMessageBox(mainWindow, {
        type: 'question',
        buttons: ['Allow this site', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        message: 'Open this site in headless Chrome?',
        detail: `${origin}

Orbyte will load it in a separate, signed-out Chrome profile and read the page text. The page is untrusted. This approval lasts until Orbyte quits.`,
      });
      return r.response === 0;
    }
  };
  const externalBrowser = createExternalBrowser({ confirm: confirmSite });
  app.on('will-quit', () => void externalBrowser.stop());
  // Live Chrome view: frames and tab state go to the renderer; navigation approvals are native dialogs like the reader above.
  const liveChrome = createLiveChrome({
    confirm: confirmSite,
    onFrame: (f) => mainWindow?.webContents.send('chrome:frame', f),
    onState: (st) => mainWindow?.webContents.send('chrome:state-changed', st),
  });
  app.on('will-quit', () => liveChrome.dispose());
  // Browser tab: the user's own signed-in browser. Clearing its saved profile is a native yes/no, like the other approvals.
  webBrowser = createWebBrowser({
    window: () => mainWindow,
    onState: (st) => mainWindow?.webContents.send('web:state-changed', st),
    confirmClear: async () => {
      if (!mainWindow) return false;
      const r = await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        buttons: ['Clear browsing data', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        message: "Clear the Browser tab's saved data?",
        detail: 'This signs you out of every site in the Browser tab and deletes its cookies and cache. Open tabs are closed. It cannot be undone.',
      });
      return r.response === 0;
    },
  });
  const web = webBrowser;
  app.on('will-quit', () => web.dispose());
  // Mission Control (Phase 9): one service per project, created on first use. Workers are task runners over git worktrees.
  const missionFor = (c: ProjectContext): MissionService => {
    let m = missionServices.get(c.id);
    if (!m) {
      const { confirmWorkspace: _skip, ...deps } = workerDeps.get(c.id)!;
      void _skip;
      m = createMissionService({
        // Pilot only: an unpackaged build with ORBYTE_E2E_WORKSPACE may set 1-2 workers. Packaged builds always use 1.
        maxConcurrency: !app.isPackaged && process.env['ORBYTE_E2E_WORKSPACE'] ? Math.min(2, Math.max(1, Number(process.env['ORBYTE_MISSION_CONCURRENCY']) || 1)) : 1,
        workspace: () => c.workspace.workspace(),
        baseDir: join(app.getPath('userData'), 'mission-worktrees', c.id),
        stateDir: join(app.getPath('userData'), 'missions', c.id),
        runnerFor: (ws) => createTaskRunner({ ...deps, workspace: () => ws }),
        pinContext: async (ws, providerId) => {
          const kind = providers.get(providerId)?.kind;
          if (kind !== 'claude-code' && kind !== 'agent-cli') return null;
          const inj = await contextService.buildInjection(ws, { budget: kind === 'agent-cli' ? DIGEST_BUDGET_ANTIGRAVITY : DIGEST_BUDGET });
          if (inj.blocked) throw new AppError('VALIDATION', `Mission not started: project memory is blocked (${inj.blocked}). Fix it in the Memory panel or start the mission with context off.`);
          return { text: inj.text, parts: inj.parts, dropped: inj.dropped, flags: inj.flags, missionId: '' };
        },
        openWorktree: async (path) => createWorkspace(createWorkspacePolicy(await openWorkspaceRoot(path)), { log: (m2) => log('warn', m2) }),
        taskStatus: (id) => recorder.getTask(id).status,
        confirm: async ({ root, title, nodes, dirty }) => {
          if (!mainWindow) return false;
          if (!app.isPackaged && process.env['ORBYTE_E2E_WORKSPACE']) return true; // E2E only; ignored in packaged builds
          const r = await dialog.showMessageBox(mainWindow, {
            type: 'question',
            buttons: ['Start mission', 'Cancel'],
            defaultId: 1,
            cancelId: 1,
            noLink: true,
            message: 'Start a mission?',
            detail: `${title.slice(0, 120)}: ${nodes} step(s), one agent at a time, each in its own git worktree outside this project.
${root}

${dirty.length ? `Uncommitted files are NOT in the workers' copy (${dirty.length}): ${dirty.slice(0, 5).join(', ')}

` : ''}A worktree isolates changes for review; it is not a sandbox. Agents can still run commands and reach the network. Nothing is merged until you review it.`,
          });
          return r.response === 0;
        },
        confirmAction: async ({ title, detail }) => {
          if (!mainWindow) return false;
          if (!app.isPackaged && process.env['ORBYTE_E2E_WORKSPACE']) return true; // E2E only; ignored in packaged builds
          const r = await dialog.showMessageBox(mainWindow, { type: 'question', buttons: ['Continue', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true, message: title.slice(0, 120), detail: detail.slice(0, 600) });
          return r.response === 0;
        },
      });
      missionServices.set(c.id, m);
    }
    return m;
  };
  const handlers: Handlers = {
    'projects:list': async () => {
      await restored;
      saveOpenProjects();
      return projects.list().map((c) => ({
        id: c.id,
        name: c.workspace.root() ? basename(c.workspace.root()!) : null,
        agents: c.runner.count,
        terminals: c.terminals.count,
        previewActive: c.preview.active,
      }));
    },
    'projects:open': () => {
      if (projects.list().length >= MAX_PROJECTS) throw new AppError('BUSY', `At most ${MAX_PROJECTS} projects can be open. Close one first.`);
      const c = makeProject(`p${nextProject++}`);
      projects.add(c);
      mainWindow?.webContents.send('projects:changed', { at: Date.now() });
      return { id: c.id, name: null, agents: 0, terminals: 0, previewActive: false };
    },
    'projects:close': async ({ id }) => {
      await missionServices.get(id)?.shutdown();
      if (id === DEFAULT_PROJECT_ID) {
        // The first project stays registered (the app always has one); removing it stops its processes and closes its folder.
        const c = projects.get(id);
        await c.shutdown();
        c.workspace.close();
        mainWindow?.webContents.send('projects:changed', { at: Date.now() });
        return { closed: true };
      }
      missionServices.delete(id);
      const closed = await projects.remove(id);
      if (closed) proofHistory.clear(id);
      mainWindow?.webContents.send('projects:changed', { at: Date.now() });
      return { closed };
    },
    // Status-line counts from the renderer: badge (macOS/Linux), taskbar flash (Windows) and a notification when a session
    // starts waiting while the window is in the background. Only numbers arrive; the text is fixed.
    'app:attention': ({ waiting, done, failed }) => {
      const total = waiting + done + failed;
      app.setBadgeCount(total);
      const w = mainWindow;
      const grew = waiting > attention.waiting;
      const anyNew = grew || done > attention.done || failed > attention.failed;
      attention = { waiting, done, failed };
      if (!w || w.isDestroyed() || w.isFocused()) return { ok: true };
      if (anyNew && process.platform === 'win32') {
        w.flashFrame(true);
        w.once('focus', () => !w.isDestroyed() && w.flashFrame(false));
      }
      if (grew && Notification.isSupported()) new Notification({ title: 'Orbyte', body: waiting === 1 ? 'A session needs you.' : `${waiting} sessions need you.` }).show();
      return { ok: true };
    },
    // See-through window (Settings > Appearance): Windows 11 acrylic or macOS vibrancy behind a transparent page.
    'app:setTranslucent': ({ on }) => {
      const w = mainWindow;
      if (!w || w.isDestroyed()) return { applied: false };
      try {
        if (process.platform === 'win32' && typeof w.setBackgroundMaterial === 'function') {
          w.setBackgroundMaterial(on ? 'acrylic' : 'none');
          w.setBackgroundColor(on ? '#00000000' : (nativeTheme.shouldUseDarkColors ? '#0a0e15' : '#f1f4f8'));
          return { applied: true };
        }
        if (process.platform === 'darwin') {
          w.setVibrancy(on ? 'under-window' : null);
          w.setBackgroundColor(on ? '#00000000' : (nativeTheme.shouldUseDarkColors ? '#0a0e15' : '#f1f4f8'));
          return { applied: true };
        }
      } catch (e) {
        log('warn', `Could not change the window material: ${e instanceof Error ? e.message : String(e)}`);
      }
      return { applied: false };
    },
    'app:checkUpdate': () => checkForUpdate(app.getVersion()),
    'app:getInfo': () => ({
      version: app.getVersion(),
      platform: process.platform,
      safeMode: store.safeMode,
      safeModeReason: publicReason,
      // The renderer asks before 'ready-to-show' fires, so fall back to time-to-first-request.
      startupMs: startupMs ?? Math.round(process.uptime() * 1000),
    }),
    'settings:get': () => settings.get(),
    'settings:update': (patch) => {
      const next = settings.update(patch);
      applyTheme(next.theme);
      return next;
    },
    'secrets:status': () => secrets.status(),
    'secrets:list': () => secrets.list(),
    'secrets:store': (req) => secrets.store(req),
    'secrets:delete': ({ id }) => secrets.remove(id),
    'github:status': () => github.state(),
    'github:signIn': () => github.signIn(),
    'github:cancelSignIn': () => github.cancel(),
    'github:repos': async () => {
      if (github.state().phase !== 'signedIn') throw new AppError('PERMISSION_DENIED', 'Sign in to GitHub in Settings → Accounts to browse your repositories.');
      return listRepos(globalThis.fetch as never, await github.token());
    },
    'github:openUrl': async ({ url }) => {
      await shell.openExternal(url); // the contract regex limits this to a github.com pull request or issue page
      return { ok: true as const };
    },
    'github:signOut': () => github.signOut(),
    'github:clone': async ({ url }) => {
      const m = /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(url.trim());
      if (!m?.[1] || m[1] === '.' || m[1] === '..') throw new AppError('VALIDATION', 'Enter a URL like https://github.com/owner/repo');
      const parent = await pickFolder();
      if (!parent) return { ok: true as const, cancelled: true, path: null };
      const dest = join(parent, m[1]);
      const token = github.state().phase === 'signedIn' ? await github.token() : undefined;
      await cloneRepo(url.trim().replace(/\/$/, ''), dest, token);
      return { ok: true as const, cancelled: false, path: dest };
    },
    'notion:connect': ({ token }) => notion.connect(token),
    'notion:disconnect': () => notion.disconnect(),
    ...scopedHandlers(projects, ['notion:status', 'notion:link', 'notion:unlink', 'notion:sync'], (c) => ({
      'notion:status': () => notion.status(c.workspace.workspace()),
      'notion:link': ({ database }) => notion.link(c.workspace.workspace(), database),
      'notion:unlink': () => notion.unlink(c.workspace.workspace()),
      'notion:sync': ({ todos }) => notion.sync(c.workspace.workspace(), todos),
    })),
    ...providerHandlers(providers),
    ...agentHandlers(recorder, approvals),
    ...scopedHandlers(projects, ['tasks:run', 'tasks:cancel', 'tasks:undo'], (c) => taskRunHandlers(c.runner)),
    ...scopedHandlers(projects, ['tasks:list', 'tasks:search', 'tasks:fork', 'tasks:external'], (c) => taskListHandlers(recorder, () => c.workspace.workspace())),
    ...scopedHandlers(projects, CONTEXT_KEYS, (c) => contextHandlers(contextService, () => c.workspace.workspace(), {
      info: (id) => {
        const p = providers.get(id);
        return { label: p.label, billing: p.billing, kind: p.kind };
      },
      run: async (id, prompt) => {
        const p = providers.get(id);
        if (p.kind !== 'claude-code' && p.kind !== 'agent-cli') throw new AppError('VALIDATION', 'Drafting needs a signed-in CLI provider');
        const t = await c.runner.start({ providerId: id, prompt });
        await c.runner.settled(t.id);
        const reply = recorder.events(t.id).filter((e) => e.type === 'model.response').pop();
        const msg = (JSON.parse(reply?.redactedPayloadJson ?? '{}') as { message?: string }).message;
        if (!msg) throw new AppError('VALIDATION', 'The model returned no reply to draft from');
        return msg;
      },
    }, hookManager)),
    ...scopedHandlers(projects, ['preview:start', 'preview:stop', 'preview:status', 'preview:nav', 'preview:device', 'preview:tab', 'preview:go', 'preview:zoom', 'preview:find', 'preview:devtools', 'preview:shot', 'preview:inspect', 'preview:open', 'preview:fullscreen'], (c) => previewHandlers(c.preview)),
    ...scopedHandlers(projects, ['missions:check', 'missions:start', 'missions:status', 'missions:cancel', 'missions:list', 'missions:review', 'missions:apply', 'missions:discard'], (c) => ({
      'missions:check': ({ plan }) => missionFor(c).check(plan),
      'missions:start': ({ providerId, plan }) => missionFor(c).start(providerId, plan),
      'missions:status': ({ missionId }) => missionFor(c).status(missionId),
      'missions:cancel': ({ missionId }) => missionFor(c).cancel(missionId),
      'missions:list': () => missionFor(c).list(),
      'missions:review': ({ missionId, nodeId }) => missionFor(c).review(missionId, nodeId),
      'missions:apply': ({ missionId, nodeId }) => missionFor(c).apply(missionId, nodeId),
      'missions:discard': ({ missionId }) => missionFor(c).discard(missionId),
    })),
    // AI commit message (R48): a draft proposal only, never a commit. One service per project so cancel reaches the running draft.
    ...scopedHandlers(projects, ['scm:draftCommit', 'scm:draftCancel'], (c) => {
      const svc = (): DraftService => {
        let d = scmDrafts.get(c.id);
        if (!d) {
          d = createDraftService({
            status: () => c.workspace.gitStatus(),
            diff: (rel, staged) => c.workspace.gitDiff(rel, staged),
            client: async (providerId) => {
              const p = providers.get(providerId);
              if (!p) throw new AppError('PROVIDER_NOT_FOUND', 'That provider no longer exists');
              if (!p.enabled) throw new AppError('VALIDATION', `${p.label} is disabled`);
              if (p.kind !== 'claude-code' && p.kind !== 'agent-cli') throw new AppError('VALIDATION', `${p.label} cannot draft commit messages (needs Claude Code or Antigravity CLI)`);
              const ws = c.workspace.workspace();
              if (!ws) throw new AppError('VALIDATION', 'Open a project folder first');
              const client = await modelClientFor(p, { reveal: (sid) => secrets.reveal(sid), cwd: ws.root, onRun: () => {}, isolated: true });
              return { client, label: p.label, kind: p.kind };
            },
          });
          scmDrafts.set(c.id, d);
        }
        return d;
      };
      return {
        'scm:draftCommit': ({ providerId }) => svc().run(providerId),
        // Optional-only request: scopedHandlers strips projectId, so this receives undefined (R52).
        'scm:draftCancel': () => ({ cancelled: scmDrafts.get(c.id)?.cancel() ?? false }),
      };
    }),
    ...scopedHandlers(projects, ['proof:run', 'proof:history'], (c) => proofHandlers(c.proof)),
    'usage:agy': () => readAgyQuota(),
    'skills:config': () => discoverClaudeConfig({ claudeHome: join(homedir(), '.claude'), projectRoot: workspace.workspace()?.root ?? null }),
    'skills:readConfig': ({ id }) => readClaudeItem(id),
    'skills:writeConfig': ({ id, text }) => writeClaudeItem(id, text),
    'skills:createConfig': (req) => createClaudeItem({ claudeHome: join(homedir(), '.claude'), projectRoot: workspace.workspace()?.root ?? null }, req),
    'usage:claude': () => readClaudeQuota(),
    ...skillsHandlers(skills, () => discoverSkills({ claudeHome: join(homedir(), '.claude'), projectRoot: workspace.workspace()?.root ?? null })),
    ...voiceHandlers(voice),
    'browser:read': ({ url }) => externalBrowser.read(url),
    'chrome:open': ({ url }) => liveChrome.open(url),
    'chrome:state': () => liveChrome.state(),
    'chrome:tab': ({ action, id, url }) => liveChrome.tab(action, id, url),
    'chrome:go': ({ url }) => liveChrome.go(url),
    'chrome:nav': ({ action }) => liveChrome.nav(action),
    'chrome:input': async (i) => {
      await liveChrome.input(i);
      return {};
    },
    'chrome:stop': () => liveChrome.stop(),
    'web:state': () => web.state(),
    'web:go': ({ input }) => web.go(input),
    'web:tab': ({ action, id }) => web.tab(action, id),
    'web:nav': ({ action }) => web.nav(action),
    'web:bounds': (b) => {
      web.setBounds(b);
      return {};
    },
    'web:clear': () => web.clear(),
    ...scopedHandlers(projects, WORKSPACE_KEYS, (c) => workspaceHandlers(c.workspace, pickFolder)),
    ...scopedHandlers(projects, ['terminal:create', 'terminal:write', 'terminal:resize', 'terminal:kill'], (c) => terminalHandlers(c.terminals)),
  };
  const dispatch = createRouter({ handlers, allowedOrigins: ALLOWED, isSafeMode: () => store.safeMode });
  for (const channel of CHANNELS) {
    ipcMain.handle(channel, (event, payload: unknown) => {
      // Only the main window's top-level frame may call IPC; same-origin subframes or other windows may not.
      const trusted = isTrustedSender(event, mainWindow ? mainWindow.webContents : null);
      if (!trusted) return { ok: false, code: 'FORBIDDEN_ORIGIN', message: 'Sender not allowed' } as const;
      return dispatch(channel, event.senderFrame?.url, payload);
    });
  }

  applyTheme(settings.get().theme);
  mainWindow = createMainWindow();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  // The preview hardens its own contents (its own origin only); the app-wide allow-list would block them.
  app.on('web-contents-created', (_e, contents) => {
    if (!webBrowser?.creating && !projects.list().some((c) => c.preview.creating)) hardenWebContents(contents, ALLOWED);
  });

  app.whenReady().then(() => {
    hardenSession(session.defaultSession, ALLOWED);
    protocol.handle('app', createAppProtocolHandler(join(__dirname, '../renderer')));
    const devOrigin = isDevBuild ? loopbackOrigin(devServerUrl) : null;
    if (devOrigin) {
      // Dev-only relaxation for Vite HMR; never part of a production build (ARCHITECTURE §4).
      session.defaultSession.webRequest.onHeadersReceived((details, cb) => {
        if (originOf(details.url) !== devOrigin) return cb({ responseHeaders: details.responseHeaders });
        cb({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [devCsp(devOrigin)] } });
      });
    }

    const userData = app.getPath('userData');
    let store: OpenResult;
    try {
      store = openDatabase({ file: join(userData, 'orbyte.sqlite'), backupsDir: join(userData, 'backups') });
    } catch (err) {
      store = { db: null, safeMode: true, safeModeReason: `Startup failed: ${err instanceof Error ? err.message : String(err)}`, backupPath: null, version: 0 };
    }
    if (store.safeMode) log('error', `Safe mode: ${store.safeModeReason}`);
    start(store);
  }).catch((err: unknown) => {
    log('error', `Fatal startup error: ${err instanceof Error ? err.message : String(err)}`);
    app.exit(1);
  });

  app.on('window-all-closed', () => app.quit());

  // Kill every shell and agent CLI tree before exit (R6); quit waits for the sweep once.
  let cleaned = false;
  app.on('before-quit', (e) => {
    const missionsLive = [...missionServices.values()].some((m) => m.active > 0);
    if (cleaned || (!projects.busy && !missionsLive)) return;
    e.preventDefault();
    void Promise.all([...missionServices.values()].map((m) => m.shutdown()))
      .then(() => projects.shutdown())
      .finally(() => {
        cleaned = true;
        app.quit();
      });
  });
}
