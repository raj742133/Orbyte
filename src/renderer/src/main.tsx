import { lazy, memo, StrictMode, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Theme } from '@astryxdesign/core/theme';
import { neutralTheme } from '@astryxdesign/theme-neutral/built';
import { App } from './App';
import { AssistantPane } from './AssistantPane';
import { Explorer } from './Explorer';
import { Finder } from './Finder';
import { CommandPalette } from './CommandPalette';
import { MenuBar } from './MenuBar';
import { ConfirmHost, confirmDialog } from './ConfirmDialog';
import { ToastHost, toast } from './Toast';
import { PreviewPane } from './PreviewPane';
import { SkillsPanel } from './SkillsPanel';
import { SessionPanel } from './SessionPanel';
import { ScmPanel } from './ScmPanel';
import { createAppStore } from './store';
import { createWorkspaceStore, saveTabs } from './workspace-store';
import type { OrbyteBridge } from '../../shared/ipc/api';
import { ActiveContext, ApiContext, ProjectIdContext, scopedApi } from './project-api';
import { ProjectsContext, type ProjectsValue } from './projects-context';
import { getModePrefs, subscribeModePrefs } from './layout-mode';
import { loadAliases, projectLabel, saveAliases, withAlias } from './project-names';
import type { TaskRun } from '../../shared/schemas/agent';
import { ProjectTabs } from './ProjectTabs';
import { StatusLine } from './StatusLine';
import { CommandBar } from './CommandBar';
import { applyDesign } from './design';
import { applyBackground, applyTranslucent, getTranslucent } from './appearance';
import { OPEN_PATH_EVENT, type OpenPathDetail } from './term-links';
import type { ProjectSummary } from '../../shared/schemas/projects';
import { BranchChip, FileStatus, WorkspaceTitle } from './WorkspaceStatus';
import '@astryxdesign/core/reset.css';
import '@astryxdesign/core/astryx.css';
import '@astryxdesign/theme-neutral/theme.css';
import '../styles/tokens.css';
import '../styles/app.css';
import '../styles/design.css';

// Monaco and xterm are large; load them after the shell has painted so startup time is not affected.
const EditorPane = lazy(() => import('./EditorPane').then((m) => ({ default: m.EditorPane })));
import { NotesArea } from './NotesArea';
import { DrawPanel } from './DrawPanel';
import { BrowserPanel } from './BrowserPanel';
const BottomPanel = lazy(() => import('./BottomPanel').then((m) => ({ default: m.BottomPanel })));

applyDesign();
applyBackground();
if (getTranslucent()) void applyTranslucent(true);
const useStore = createAppStore(window.orbyte);
void useStore.getState().load();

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

const ProjectView = memo(function ProjectView({ id, active }: { id: string; active: boolean }) {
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
      void useWs.getState().openAt(p.replace(/\\/g, '/'), d.line);
    };
    window.addEventListener(OPEN_PATH_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_PATH_EVENT, onOpen);
  }, [id, useWs]);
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
            menu={(goTo) => <MenuBar useWs={useWs} goTo={goTo} />}
            statusStart={<BranchChip useWs={useWs} />}
            statusEnd={<FileStatus useWs={useWs} />}
            slots={{
              explorer: <Explorer useWs={useWs} />,
              scm: <ScmPanel useWs={useWs} />,
              assistant: <ProjectAssistant api={api} useWs={useWs} />,
              preview: <PreviewPane useWs={useWs} />,
              session: <SessionPanel useWs={useWs} />,
              skills: <SkillsPanel useWs={useWs} />,
              notes: <NotesArea useWs={useWs} />,
              draw: <DrawPanel useWs={useWs} />,
              browser: <BrowserPanel />,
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
              <CommandPalette useWs={useWs} />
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
  const refresh = useCallback(async () => {
    const r = await window.orbyte.projects.list();
    if (r.ok) setList(r.data);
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
  const add = useCallback(async () => {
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
  return (
    <ProjectsContext.Provider value={projectsValue}>
      <div className="projects-root">
        {layout === 'ide' ? <ProjectTabs list={list} current={shown} labelOf={projectsValue.labelOf} onSelect={setCurrent} onAdd={add} onClose={close} /> : null}
        <div className="project-views">
          {list.map((p) => (
            <ProjectView key={p.id} id={p.id} active={p.id === shown} />
          ))}
        </div>
        <StatusLine />
        <CommandBar />
        <ConfirmHost />
        <ToastHost />
      </div>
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
