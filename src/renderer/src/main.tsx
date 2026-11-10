import { lazy, StrictMode, Suspense, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Theme } from '@astryxdesign/core/theme';
import { neutralTheme } from '@astryxdesign/theme-neutral/built';
import { App } from './App';
import { AssistantPane } from './AssistantPane';
import { Explorer } from './Explorer';
import { Finder } from './Finder';
import { CommandPalette } from './CommandPalette';
import { MenuBar } from './MenuBar';
import { PreviewPane } from './PreviewPane';
import { createAppStore } from './store';
import { createWorkspaceStore } from './workspace-store';
import { BranchChip, FileStatus, WorkspaceTitle } from './WorkspaceStatus';
import '@astryxdesign/core/reset.css';
import '@astryxdesign/core/astryx.css';
import '@astryxdesign/theme-neutral/theme.css';
import '../styles/tokens.css';
import '../styles/app.css';
import '../styles/glass.css';

// Monaco and xterm are large; load them after the shell has painted so startup time is not affected.
const EditorPane = lazy(() => import('./EditorPane').then((m) => ({ default: m.EditorPane })));
const BottomPanel = lazy(() => import('./BottomPanel').then((m) => ({ default: m.BottomPanel })));

const useStore = createAppStore(window.orbyte);
const useWs = createWorkspaceStore(window.orbyte);
void useStore.getState().load();
window.orbyte.events?.on('workspace:changed', () => void useWs.getState().syncFromDisk());

const loading = <p className="muted">Loading…</p>;

function Assistant() {
  const file = useWs((s) => s.file?.path ?? null);
  const project = useWs((s) => s.info?.name ?? null);
  const revealChange = useWs((s) => s.revealChange);
  return <AssistantPane api={window.orbyte} context={{ file, project, onApplied: (p) => void revealChange(p) }} />;
}

function Themed({ children }: { children: ReactNode }) {
  const mode = useStore((s) => s.settings.theme);
  return (
    <Theme theme={neutralTheme} mode={mode}>
      {children}
    </Theme>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Themed>
    <App
      useStore={useStore}
      title={<WorkspaceTitle useWs={useWs} />}
      menu={(goTo) => <MenuBar useWs={useWs} goTo={goTo} />}
      statusStart={<BranchChip useWs={useWs} />}
      statusEnd={<FileStatus useWs={useWs} />}
      slots={{
        explorer: <Explorer useWs={useWs} />,
        assistant: <Assistant />,
        preview: <PreviewPane useWs={useWs} />,
        editor: (
          <Suspense fallback={loading}>
            <EditorPane useWs={useWs} />
          </Suspense>
        ),
        terminal: (
          <Suspense fallback={loading}>
            <BottomPanel api={window.orbyte} useWs={useWs} />
          </Suspense>
        ),
      }}
    />
    <Finder useWs={useWs} api={window.orbyte} />
    <CommandPalette useWs={useWs} />
    </Themed>
  </StrictMode>,
);
