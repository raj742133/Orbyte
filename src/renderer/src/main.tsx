import { lazy, memo, StrictMode, Suspense, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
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
import { ToastHost } from './Toast';
import { PreviewPane } from './PreviewPane';
import { SkillsPanel } from './SkillsPanel';
import { ContextPanel } from './ContextPanel';
import { createAppStore } from './store';
import { createWorkspaceStore } from './workspace-store';
import type { OrbyteBridge } from '../../shared/ipc/api';
import { ActiveContext, ApiContext, scopedApi } from './project-api';
import { ProjectTabs } from './ProjectTabs';
import type { ProjectSummary } from '../../shared/schemas/projects';
import { BranchChip, FileStatus, WorkspaceTitle } from './WorkspaceStatus';
import '@astryxdesign/core/reset.css';
import '@astryxdesign/core/astryx.css';
import '@astryxdesign/theme-neutral/theme.css';
import '../styles/tokens.css';
import '../styles/app.css';

// Monaco and xterm are large; load them after the shell has painted so startup time is not affected.
const EditorPane = lazy(() => import('./EditorPane').then((m) => ({ default: m.EditorPane })));
import { NotepadPanel } from './NotepadPanel';
import { DrawPanel } from './DrawPanel';
import { BrowserPanel } from './BrowserPanel';
const BottomPanel = lazy(() => import('./BottomPanel').then((m) => ({ default: m.BottomPanel })));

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
  const revealChange = useWs((s) => s.revealChange);
  const context = useMemo(() => ({ file, project, onApplied: (p: string) => void revealChange(p) }), [file, project, revealChange]);
  return <AssistantPane api={api} context={context} />;
}

const ProjectView = memo(function ProjectView({ id, active }: { id: string; active: boolean }) {
  const api = useMemo(() => scopedApi(window.orbyte, id), [id]);
  const useWs = useMemo(() => createWorkspaceStore(api), [api]);
  useEffect(
    () => window.orbyte.events?.on('workspace:changed', (e) => {
      if ((e.projectId ?? 'default') === id) void useWs.getState().syncFromDisk();
    }),
    [id, useWs],
  );
  return (
    <ApiContext.Provider value={api}>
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
              assistant: <ProjectAssistant api={api} useWs={useWs} />,
              preview: <PreviewPane useWs={useWs} />,
              skills: (
                <>
                  <ContextPanel />
                  <SkillsPanel />
                </>
              ),
              notes: <NotepadPanel useWs={useWs} />,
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
    return () => {
      off?.();
      clearInterval(t);
    };
  }, [refresh]);
  const shown = list.some((p) => p.id === current) ? current : 'default';
  const add = async () => {
    const r = await window.orbyte.projects.open();
    if (r.ok) {
      await refresh();
      setCurrent(r.data.id);
    }
  };
  const close = async (p: ProjectSummary) => {
    if (p.agents > 0 || p.terminals > 0) {
      if (!(await confirmDialog('Close this project? Its running agents and terminals will be stopped.', 'Close project'))) return;
    }
    const r = await window.orbyte.projects.close({ id: p.id });
    if (r.ok) {
      setCurrent('default');
      await refresh();
    }
  };
  return (
    <div className="projects-root">
      <ProjectTabs list={list} current={shown} onSelect={setCurrent} onAdd={add} onClose={close} />
      <div className="project-views">
        {list.map((p) => (
          <ProjectView key={p.id} id={p.id} active={p.id === shown} />
        ))}
      </div>
      <ConfirmHost />
      <ToastHost />
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Themed>
      <Root />
    </Themed>
  </StrictMode>,
);
