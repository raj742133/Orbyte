// Orbyte main process: lifecycle, protocol, window, IPC wiring.
import { join, resolve } from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, protocol, safeStorage, session, shell } from 'electron';
import { CHANNELS } from '../shared/ipc/channels';
import type { Settings } from '../shared/schemas/app';
import { createRouter, originOf, type Handlers } from './ipc/router';
import { openDatabase, scrubBackups, type OpenResult } from './persistence/db';
import { createAppProtocolHandler } from './protocol';
import { log, redactor } from './redact';
import { createSecretsService } from './secrets';
import { createProviderRegistry } from './providers/registry';
import { providerHandlers } from './providers/handlers';
import { createRecorder } from './agent/recorder';
import { createApprovalBroker } from './agent/runtime';
import { agentHandlers } from './agent/handlers';
import { createPreview, previewHandlers } from './preview';
import { createProof, proofHandlers } from './proof';
import { createSkills, skillsHandlers } from './skills/installer';
import { createTaskRunner, taskRunHandlers, type TaskRunner } from './agent/tasks';
import { modelClientFor } from './providers/clients';
import { createSettingsService } from './settings';
import { createTerminalManager, terminalHandlers, type TerminalManager } from './pty';
import { createWorkspaceSession, workspaceHandlers } from './workspace-session';
import { allowedOrigins, APP_ORIGIN, createWindowOptions, devCsp, hardenSession, hardenWebContents, loopbackOrigin } from './window';

const isDevBuild = import.meta.env.DEV;
const devServerUrl = isDevBuild ? process.env['ELECTRON_RENDERER_URL'] : undefined; // loopback only: see loopbackOrigin
const ALLOWED = allowedOrigins(isDevBuild, devServerUrl);

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

// Test isolation for E2E runs (`electron .`); ignored in packaged builds.
const userDataOverride = app.isPackaged ? undefined : process.env['ORBYTE_USER_DATA_DIR'];
if (userDataOverride) app.setPath('userData', resolve(userDataOverride));

let mainWindow: BrowserWindow | null = null;
let startupMs: number | null = null;
let terminals: TerminalManager | null = null;
let runner: TaskRunner | null = null;
let preview: ReturnType<typeof createPreview> | null = null;
let proof: ReturnType<typeof createProof> | null = null;

function applyTheme(theme: Settings['theme']): void {
  nativeTheme.themeSource = theme;
}

function createMainWindow(): BrowserWindow {
  // Hardening is applied app-wide in 'web-contents-created'.
  const win = new BrowserWindow(createWindowOptions(join(__dirname, '../preload/index.cjs')));
  win.once('ready-to-show', () => {
    startupMs = Math.round(process.uptime() * 1000);
    log('info', `startup: window ready in ${startupMs} ms`);
    win.show();
  });
  win.on('closed', () => {
    mainWindow = null;
    void terminals?.killAll();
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
  const providers = createProviderRegistry(store.db, (id) => secrets.list().some((s) => s.id === id));
  // Flight Recorder: work left open by a previous run is recorded as interrupted, never resumed.
  // In safe mode the (read-only) DB still serves history reads; recovery waits for a normal start.
  const recorder = createRecorder(store.db, { redactor });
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
  const workspace = createWorkspaceSession(
    (m) => log('warn', m),
    (abs) => shell.trashItem(abs),
    () => mainWindow?.webContents.send('workspace:changed', { at: Date.now() }),
    (abs) => shell.showItemInFolder(abs),
  );
  // Dev/E2E only: open this folder instead of showing the picker. Ignored in packaged builds.
  const e2eWorkspace = app.isPackaged ? undefined : process.env['ORBYTE_E2E_WORKSPACE'];
  const pickFolder = async (): Promise<string | null> => {
    if (e2eWorkspace) return resolve(e2eWorkspace);
    if (!mainWindow) return null;
    const r = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
    return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
  };

  terminals = createTerminalManager({
    redactor,
    cwd: () => workspace.root(),
    sink: {
      data: (e) => mainWindow?.webContents.send('terminal:data', e),
      exit: (e) => mainWindow?.webContents.send('terminal:exit', e),
    },
  });
  runner = createTaskRunner({
    recorder,
    broker: approvals,
    provider: (id) => providers.get(id),
    workspace: () => workspace.workspace(),
    clientFor: (p, ctx) => modelClientFor(p, { reveal: (id) => secrets.reveal(id), ...ctx }),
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
        detail: `${root}\n\nThe agent may read files here and propose changes. Each change still needs your approval; commands, network and publishing are never covered by it.`,
      });
      return r.response === 0;
    },
    onProgress: (e) => mainWindow?.webContents.send('tasks:progress', e),
    onUsage: (u) => mainWindow?.webContents.send('tasks:usage', u),
  });
  const previewMgr = createPreview({ workspace: () => workspace.workspace(), redact: (s) => redactor.redact(s) });
  preview = previewMgr;
  const proofMgr = createProof({ workspace: () => workspace.workspace(), redact: (s) => redactor.redact(s) });
  proof = proofMgr;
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
  const handlers: Handlers = {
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
    ...providerHandlers(providers),
    ...agentHandlers(recorder, approvals),
    ...taskRunHandlers(runner),
    ...previewHandlers(previewMgr),
    ...proofHandlers(proofMgr),
    ...skillsHandlers(skills),
    ...workspaceHandlers(workspace, pickFolder),
    ...terminalHandlers(terminals),
  };
  const dispatch = createRouter({ handlers, allowedOrigins: ALLOWED, isSafeMode: () => store.safeMode });
  for (const channel of CHANNELS) {
    ipcMain.handle(channel, (event, payload: unknown) => {
      // Only the main window's top-level frame may call IPC; same-origin subframes or other windows may not.
      const trusted = mainWindow !== null && event.sender === mainWindow.webContents && event.senderFrame === event.sender.mainFrame;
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
    if (!preview?.creating) hardenWebContents(contents, ALLOWED);
  });

  app.whenReady().then(() => {
    hardenSession(session.defaultSession);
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
    if (cleaned || (!terminals?.count && !runner?.count && !preview?.active && !proof?.active)) return;
    e.preventDefault();
    void Promise.all([terminals?.killAll(), runner?.cancelAll(), preview?.shutdown(), proof?.shutdown()]).finally(() => {
      cleaned = true;
      app.quit();
    });
  });
}
