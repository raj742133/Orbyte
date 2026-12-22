import { createContext, lazy, memo, StrictMode, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Theme } from '@astryxdesign/core/theme';
import { neutralTheme } from '@astryxdesign/theme-neutral/built';
import { App } from './App';
import { AssistantPane } from './AssistantPane';
import { Explorer } from './Explorer';
import { Finder } from './Finder';
import { CommandPalette, OPEN_SETTINGS_EVENT } from './CommandPalette';
import { installDiagnostics } from './diagnostics';
import { UsageHistory } from './UsageHistory';
import { MenuBar } from './MenuBar';
import { ConfirmHost, choiceDialog, confirmDialog } from './ConfirmDialog';
import { ToastHost, toast } from './Toast';
import { SkillsPanel } from './SkillsPanel';
import { SessionPanel } from './SessionPanel';
import { ScmPanel } from './ScmPanel';
import { createAppStore } from './store';
import { ExtensionsPanel } from './ExtensionsPanel';
import { bindExtensionStore } from './extensions-state';
import { createWorkspaceStore, saveTabs } from './workspace-store';
import type { OrbyteBridge } from '../../shared/ipc/api';
import { ActiveContext, ApiContext, ProjectIdContext, scopedApi } from './project-api';
import { openChat, ProjectsContext, type ProjectsValue } from './projects-context';
import { GO_PANE_EVENT, matchShortcut, NEW_SHELL_EVENT, SIDEBAR_KEY, STEP_CHAT_EVENT } from './app-shortcuts';
import { showEditor, showEditorAuto } from './show-editor';
import { CLOSE_CHAT_EVENT, PAST_CHATS_EVENT, getSideLayout } from './sidebar-layout';
import { projectOrder, stepProject } from './project-order';
import { PastChats } from './PastChats';
import { Onboarding } from './Onboarding';
import { getModePrefs, subscribeModePrefs } from './layout-mode';
import { loadAliases, projectLabel, saveAliases, withAlias } from './project-names';
import type { TaskRun } from '../../shared/schemas/agent';
import { ProjectTabs } from './ProjectTabs';
import { CommandBar } from './CommandBar';
import { Pointer } from './Pointer';
import { applyDesign } from './design';
import { applyBackground, applyPalette, applyTranslucent, getTranslucent } from './appearance';
import { OPEN_PATH_EVENT, type OpenPathDetail } from './term-links';
import { localUrl, OPEN_LOCAL_URL_EVENT, type OpenLocalUrlDetail } from './local-servers';
import type { ProjectSummary } from '../../shared/schemas/projects';
import { BranchChip, FileStatus, WorkspaceTitle } from './WorkspaceStatus';
import '@astryxdesign/core/reset.css';
import '@astryxdesign/core/astryx.css';
import '@astryxdesign/theme-neutral/theme.css';
import '../styles/tokens.css';
import '../styles/app.css';
import '../styles/design.css';
import '../styles/layout.css'; // responsive layout, scrolling and title-bar rules (round 8)
import '../styles/palettes.css'; // last: colour themes override the default tokens

// Monaco and xterm are large; load them after the shell has painted so startup time is not affected.
const EditorPane = lazy(() => import('./EditorPane').then((m) => ({ default: m.EditorPane })));
import { NotesArea } from './NotesArea';
import { DrawPanel } from './DrawPanel';
import { BrowserPanel } from './BrowserPanel';
import { MissionsView } from './MissionsView';
import { HelpPanel } from './HelpPanel';
import { WindowControls } from './WindowControls';
import { startIdeSelectionSync } from './ide-bridge';
const BottomPanel = lazy(() => import('./BottomPanel').then((m) => ({ default: m.BottomPanel })));

applyDesign();
applyPalette();
applyBackground();
try {
  if (localStorage.getItem(SIDEBAR_KEY)) document.documentElement.dataset['sidebar'] = 'hidden';
} catch {
  /* storage blocked */
}
if (getTranslucent()) void applyTranslucent(true);
installDiagnostics();
const useStore = createAppStore(window.orbyte);
void useStore.getState().load();
bindExtensionStore(useStore);
// Claude Code IDE bridge: the open file and selection follow the editor into connected terminal sessions.
if (window.orbyte?.ide) startIdeSelectionSync(window.orbyte);

const loading = <p className="muted">Loading…</p>;

function Themed({ children }: { children: ReactNode }) {
  const mode = useStore((s) => s.settings.theme);
  return (
    <Theme theme={neutralTheme} mode={mode}>
      {children}
    </Theme>
  );
}

// Declared at module level on purpose: a component defined inside ProjectView gets a new identity on every render,
// which remounted the pane (and wiped the chosen provider, model and open chat) each time the project list refreshed.
function ProjectAssistant({ api, useWs }: { api: OrbyteBridge; useWs: ReturnType<typeof createWorkspaceStore> }) {
  const file = useWs((s) => s.file?.path ?? null);
  const project = useWs((s) => s.info?.name ?? null);
  const followChange = useWs((s) => s.followChange);
  const setAgentRun = useWs((s) => s.setAgentRun);
  const context = useMemo(() => ({ file, project, onApplied: (p: string) => void followChange(p), onRunning: setAgentRun }), [file, project, followChange, setAgentRun]);
  return <AssistantPane api={api} context={context} />;
}

// One workspace store per project, created on first use so the app root can also open a project's folder
// (the picker's result has to land in the same store the project's Explorer reads).
const wsStores = new Map<string, ReturnType<typeof createWorkspaceStore>>();
const storeFor = (id: string) => {
  let s = wsStores.get(id);
  if (!s) {
    s = createWorkspaceStore(scopedApi(window.orbyte, id));
    wsStores.set(id, s);
  }
  return s;
};

// Closing the window with unsaved edits in any project: stop the close once and ask (Save all / Discard / Cancel).
let closeApproved = false;
window.addEventListener('beforeunload', (e) => {
  if (closeApproved) return;
  const dirty = [...wsStores.values()].filter((st) => st.getState().tabs.some((t) => t.draft !== t.content && !t.binary));
  if (!dirty.length) return;
  e.preventDefault();
  e.returnValue = '';
  void (async () => {
    const n = dirty.reduce((a, st) => a + st.getState().tabs.filter((t) => t.draft !== t.content && !t.binary).length, 0);
    const label = n === 1 ? 'One file has' : `${n} files have`;
    const choice = await choiceDialog(`${label} unsaved changes. Save before closing Orbyte?`, 'Save all and close', "Don't save");
    if (choice === false) return;
    if (choice === true) for (const st of dirty) if (!(await st.getState().saveAll())) return; // a failed save keeps the window open
    closeApproved = true;
    window.close();
  })();
});

/** The IDE layout's project tabs, shown in the on-screen project's title bar (one header row, not two). */
const ProjectTabsSlot = createContext<ReactNode>(null);

const ProjectView = memo(function ProjectView({ id, active }: { id: string; active: boolean }) {
  const projectTabs = useContext(ProjectTabsSlot);
  const api = useMemo(() => scopedApi(window.orbyte, id), [id]);
  const useWs = useMemo(() => storeFor(id), [id]);
  useEffect(
    () => window.orbyte.events?.on('workspace:changed', (e) => {
      if ((e.projectId ?? 'default') === id) void useWs.getState().syncFromDisk();
    }),
    [id, useWs],
  );
  // Ctrl/Cmd+click on a path in this project's terminal: open it (paths under the folder become relative; main still checks them).
  useEffect(() => {
    const onOpen = (e: Event) => {
      const d = (e as CustomEvent<OpenPathDetail>).detail;
      if (!d || d.projectId !== id) return;
      const root = useWs.getState().info?.root;
      let p = d.path.replace(/^\.[\\/]/, '');
      if (root && p.toLowerCase().startsWith(root.toLowerCase())) p = p.slice(root.length).replace(/^[\\/]+/, '');
      void useWs.getState().openAt(p.replace(/\\/g, '/'), d.line).then(showEditor);
    };
    window.addEventListener(OPEN_PATH_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_PATH_EVENT, onOpen);
  }, [id, useWs]);
  // A dev server's address clicked in this project's terminal: show it in the Browser, in a new tab unless it is already there.
  useEffect(() => {
    const onOpen = async (e: Event) => {
      const d = (e as CustomEvent<OpenLocalUrlDetail>).detail;
      const url = d?.projectId === id ? localUrl(d.url) : null;
      if (!url) return;
      window.dispatchEvent(new CustomEvent(GO_PANE_EVENT, { detail: { area: 'browser' } }));
      const r = await api.web.state({});
      const tabs = r.ok ? r.data.tabs : [];
      const same = tabs.find((t) => localUrl(t.url) && new URL(t.url).origin === new URL(url).origin);
      if (same) {
        await api.web.tab({ action: 'select', id: same.id });
        return;
      }
      const shown = r.ok ? tabs.find((t) => t.id === r.data.activeTab) : undefined;
      if (shown && shown.url !== 'about:blank') await api.web.tab({ action: 'new' });
      await api.web.go({ input: url });
    };
    const h = (e: Event) => void onOpen(e);
    window.addEventListener(OPEN_LOCAL_URL_EVENT, h);
    return () => window.removeEventListener(OPEN_LOCAL_URL_EVENT, h);
  }, [api, id]);
  // Restart restore: adopt a folder main reopened for this project, and keep its open tabs for next time.
  useEffect(() => {
    void useWs.getState().adoptCurrent();
    const offChanged = window.orbyte.events?.on('projects:changed', () => void useWs.getState().adoptCurrent());
    const offTabs = useWs.subscribe((s, prev) => {
      if (!s.info || (s.tabs === prev.tabs && s.file === prev.file)) return;
      saveTabs(s.info.root, s.tabs.map((t) => t.path), s.file?.path ?? null);
    });
    return () => {
      offChanged?.();
      offTabs();
    };
  }, [useWs]);
  // An agent edit was followed into the editor (approved patch, a file changing during a run, an accepted IDE-bridge
  // edit): the Agent layout brings this project's Code tab forward so the marked lines are visible.
  useEffect(
    () => useWs.subscribe((s, prev) => {
      if (s.live && s.live !== prev.live && s.live.sticky) showEditorAuto(id);
    }),
    [id, useWs],
  );
  // A folder opened or closed from the Explorer (not the project strip) must update the project list right away.
  useEffect(
    () => useWs.subscribe((s, prev) => {
      if ((s.info?.name ?? null) !== (prev.info?.name ?? null)) window.dispatchEvent(new Event('orbyte:folder-changed'));
    }),
    [useWs],
  );
  return (
    <ApiContext.Provider value={api}>
      <ProjectIdContext.Provider value={id}>
      <ActiveContext.Provider value={active}>
        <div className="project-view" hidden={!active}>
          <App
            useStore={useStore}
            title={<WorkspaceTitle useWs={useWs} />}
            menu={(goTo) => <MenuBar useWs={useWs} goTo={goTo} useStore={useStore} />}
            tabs={active ? projectTabs : null}
            statusStart={<BranchChip useWs={useWs} />}
            statusEnd={<FileStatus useWs={useWs} />}
            slots={{
              explorer: <Explorer useWs={useWs} />,
              scm: <ScmPanel useWs={useWs} />,
              assistant: <ProjectAssistant api={api} useWs={useWs} />,
              session: <SessionPanel useWs={useWs} />,
              skills: <SkillsPanel useWs={useWs} />,
              extensions: <ExtensionsPanel />,
              notes: <NotesArea useWs={useWs} />,
              draw: <DrawPanel useWs={useWs} />,
              browser: <BrowserPanel />,
              missions: <MissionsView useWs={useWs} />,
              help: <HelpPanel />,
              editor: (
                <Suspense fallback={loading}>
                  <EditorPane useWs={useWs} />
                </Suspense>
              ),
              terminal: (
                <Suspense fallback={loading}>
                  <BottomPanel api={api} useWs={useWs} />
                </Suspense>
              ),
            }}
          />
          {active ? (
            <>
              <Finder useWs={useWs} api={api} />
              <CommandPalette useWs={useWs} useStore={useStore} />
              <UsageHistory />
            </>
          ) : null}
        </div>
      </ActiveContext.Provider>
      </ProjectIdContext.Provider>
    </ApiContext.Provider>
  );
});

function Root() {
  const [list, setList] = useState<ProjectSummary[]>([{ id: 'default', name: null, agents: 0, terminals: 0, previewActive: false }]);
  const [current, setCurrent] = useState('default');
  // Several things refresh the list at once (events, the timer, the + handler). Only the newest request's answer is
  // applied: an older one landing late would bring back a project that had no folder yet, and the next + would reuse
  // it instead of opening another project.
  const listSeq = useRef(0);
  const refresh = useCallback(async () => {
    const seq = ++listSeq.current;
    const r = await window.orbyte.projects.list();
    if (r.ok && seq === listSeq.current) setList(r.data);
  }, []);
  useEffect(() => {
    void refresh();
    const off = window.orbyte.events?.on('projects:changed', () => void refresh());
    const t = setInterval(() => void refresh(), 4000);
    const onFolder = () => void refresh();
    window.addEventListener('orbyte:folder-changed', onFolder);
    return () => {
      off?.();
      clearInterval(t);
      window.removeEventListener('orbyte:folder-changed', onFolder);
    };
  }, [refresh]);
  const shown = list.some((p) => p.id === current) ? current : 'default';
  // Each folder's own chats for the Chat layout's tree (main filters tasks:list to the project's folder).
  const [chats, setChats] = useState<Record<string, TaskRun[] | null>>({});
  const listIds = list.map((p) => p.id).join(',');
  const refreshChats = useCallback(async () => {
    const ids = listIds.split(',');
    const entries = await Promise.all(
      ids.map(async (pid): Promise<[string, TaskRun[] | null]> => {
        try {
          const r = await scopedApi(window.orbyte, pid).tasks.list();
          return [pid, r.ok ? r.data : null];
        } catch {
          return [pid, null];
        }
      }),
    );
    setChats((prev) => {
      const next: Record<string, TaskRun[] | null> = {};
      for (const [pid, rows] of entries) next[pid] = rows ?? prev[pid] ?? null;
      return JSON.stringify(next) === JSON.stringify(prev) ? prev : next;
    });
  }, [listIds]);
  useEffect(() => {
    void refreshChats();
    const t = setInterval(() => void refreshChats(), 4000);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = window.orbyte.events?.on('tasks:progress', (e) => {
      if (e.partial || timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void refreshChats();
      }, 800);
    });
    return () => {
      clearInterval(t);
      off?.();
      if (timer) clearTimeout(timer);
    };
  }, [refreshChats]);
  const listRef = useRef(list);
  listRef.current = list;
  const [aliases, setAliases] = useState(loadAliases);
  const layout = useSyncExternalStore(subscribeModePrefs, getModePrefs).layout;
  // Open a folder in a project that has none yet, or in a new project. Cancelling the picker leaves nothing behind.
  // Each + waits for the one before it: while a project's folder is still opening it looks empty, and a second +
  // would reuse it instead of opening another project.
  const addOne = useCallback(async () => {
    const empty = listRef.current.find((p) => p.name === null);
    let id = empty?.id;
    let created = false;
    if (!id) {
      const r = await window.orbyte.projects.open();
      if (!r.ok) {
        toast(r.message || 'No more projects can be opened.', 'error');
        return;
      }
      id = r.data.id;
      created = true;
    }
    const store = storeFor(id);
    await store.getState().openFolder();
    if (!store.getState().info) {
      if (created) {
        wsStores.delete(id);
        await window.orbyte.projects.close({ id });
      }
      await refresh();
      return;
    }
    await refresh();
    setCurrent(id);
  }, [refresh]);
  const adding = useRef<Promise<void>>(Promise.resolve());
  const add = useCallback(() => {
    const run = adding.current.then(addOne);
    adding.current = run.catch(() => undefined);
    return run;
  }, [addOne]);
  const remove = useCallback(
    async (id: string) => {
      const p = listRef.current.find((x) => x.id === id);
      if (!p) return;
      if (p.agents > 0 || p.terminals > 0) {
        if (!(await confirmDialog('Remove this project? Its running agents and terminals will be stopped.', 'Remove project'))) return;
      }
      const r = await window.orbyte.projects.close({ id });
      if (!r.ok) {
        toast(r.message || 'The project could not be removed.', 'error');
        return;
      }
      if (id === 'default') storeFor(id).getState().folderClosed();
      else wsStores.delete(id);
      setCurrent((cur) => (cur === id ? 'default' : cur));
      await refresh();
    },
    [refresh],
  );
  const rename = useCallback((id: string, name: string) => {
    const folder = listRef.current.find((x) => x.id === id)?.name;
    if (!folder) return;
    setAliases((cur) => {
      const next = withAlias(cur, folder, name);
      saveAliases(next);
      return next;
    });
  }, []);
  const close = (p: ProjectSummary) => remove(p.id);
  const projectsValue = useMemo<ProjectsValue>(
    () => ({
      list,
      current: shown,
      chats,
      select: setCurrent,
      add,
      remove,
      rename,
      labelOf: (id) => {
        const i = list.findIndex((x) => x.id === id);
        return i < 0 ? 'Project' : projectLabel(list[i]!, i, aliases);
      },
      refreshChats,
    }),
    [list, shown, chats, refreshChats, add, remove, rename, aliases],
  );
  // App-wide shortcuts (capture phase, so they work from the terminal too; see app-shortcuts.ts for the key table).
  const shownRef = useRef(shown);
  shownRef.current = shown;
  useEffect(() => {
    const mac = navigator.platform.toLowerCase().includes('mac');
    const onKey = (e: KeyboardEvent) => {
      const t = e.target instanceof Element ? e.target : null;
      const a = matchShortcut(e, { mac, inTerminal: !!t?.closest('.xterm'), inEditor: !!t?.closest('.monaco-editor'), inChat: !!t?.closest('.asst') });
      if (!a) return;
      const pid = shownRef.current;
      const fire = (name: string, detail: object) => window.dispatchEvent(new CustomEvent(name, { detail: { projectId: pid, ...detail } }));
      const order = () => projectOrder(listRef.current, getModePrefs().layout, getSideLayout());
      if (a.kind === 'project') {
        const p = order()[a.index];
        if (!p) return;
        setCurrent(p);
      } else if (a.kind === 'cycle-project') {
        const p = stepProject(order(), pid, a.dir);
        if (!p) return;
        setCurrent(p);
      } else if (a.kind === 'help') {
        fire(GO_PANE_EVENT, { area: 'help' });
      } else if (a.kind === 'settings') {
        window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_EVENT));
      } else if (a.kind === 'new-chat') {
        fire(GO_PANE_EVENT, { area: 'assistant' });
        openChat(pid, null);
      } else if (a.kind === 'new-shell') {
        fire(GO_PANE_EVENT, { area: 'terminal' });
        fire(NEW_SHELL_EVENT, {});
      }
      else if (a.kind === 'step-chat') fire(STEP_CHAT_EVENT, { dir: a.dir });
      else if (a.kind === 'cycle-pane') fire(GO_PANE_EVENT, { cycle: a.dir });
      else if (a.kind === 'pane') fire(GO_PANE_EVENT, { index: a.index });
      else if (a.kind === 'close-chat') fire(CLOSE_CHAT_EVENT, {});
      else if (a.kind === 'past-chats') window.dispatchEvent(new CustomEvent(PAST_CHATS_EVENT));
      else {
        const hidden = document.documentElement.dataset['sidebar'] !== 'hidden';
        if (hidden) document.documentElement.dataset['sidebar'] = 'hidden';
        else delete document.documentElement.dataset['sidebar'];
        try { localStorage.setItem(SIDEBAR_KEY, hidden ? '1' : ''); } catch { /* ignore */ }
      }
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  return (
    <ProjectsContext.Provider value={projectsValue}>
      <ProjectTabsSlot.Provider value={layout === 'ide' ? <ProjectTabs list={list} current={shown} labelOf={projectsValue.labelOf} onSelect={setCurrent} onAdd={add} onClose={close} /> : null}>
      <div className="projects-root" data-tabs={layout === 'ide' ? '' : undefined}>
        <div className="project-views">
          {list.map((p) => (
            <ProjectView key={p.id} id={p.id} active={p.id === shown} />
          ))}
        </div>
        <CommandBar useStore={useStore} />
        <Pointer />
        <PastChats />
        <Onboarding useStore={useStore} />
        <ConfirmHost />
        <ToastHost />
        <WindowControls useStore={useStore} />
      </div>
      </ProjectTabsSlot.Provider>
    </ProjectsContext.Provider>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Themed>
      <Root />
    </Themed>
  </StrictMode>,
);
