import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { AssistantPane } from './AssistantPane';
import { Explorer } from './Explorer';
import { createAppStore } from './store';
import { createWorkspaceStore } from './workspace-store';
import { BranchChip, FileStatus, WorkspaceTitle } from './WorkspaceStatus';
import '../styles/tokens.css';
import '../styles/app.css';

// Monaco and xterm are large; load them after the shell has painted so startup time is not affected.
const EditorPane = lazy(() => import('./EditorPane').then((m) => ({ default: m.EditorPane })));
const TerminalPane = lazy(() => import('./TerminalPane').then((m) => ({ default: m.TerminalPane })));

const useStore = createAppStore(window.orbyte);
const useWs = createWorkspaceStore(window.orbyte);
void useStore.getState().load();

const loading = <p className="muted">Loading…</p>;

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App
      useStore={useStore}
      title={<WorkspaceTitle useWs={useWs} />}
      statusStart={<BranchChip useWs={useWs} />}
      statusEnd={<FileStatus useWs={useWs} />}
      slots={{
        explorer: <Explorer useWs={useWs} />,
        assistant: <AssistantPane api={window.orbyte} />,
        editor: (
          <Suspense fallback={loading}>
            <EditorPane useWs={useWs} />
          </Suspense>
        ),
        terminal: (
          <Suspense fallback={loading}>
            <TerminalPane api={window.orbyte} />
          </Suspense>
        ),
      }}
    />
  </StrictMode>,
);
