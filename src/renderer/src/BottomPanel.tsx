// Bottom dock views next to the terminal: Problems (editor diagnostics) and Output (agent task progress).
// Everything shown is untrusted text (model/CLI output, file contents) and rendered as plain text.
import { lazy, Suspense, useEffect, useState } from 'react';
import type { OrbyteBridge } from '../../shared/ipc/api';
import type { WorkspaceStore } from './workspace-store';

const TerminalPane = lazy(() => import('./TerminalPane').then((m) => ({ default: m.TerminalPane })));
const ProblemsList = lazy(() => import('./ProblemsList').then((m) => ({ default: m.ProblemsList })));

type View = 'terminal' | 'problems' | 'output';
const MAX_LINES = 500;

function OutputLog({ api }: { api: OrbyteBridge }) {
  const [lines, setLines] = useState<string[]>([]);
  useEffect(
    () =>
      api.events.on('tasks:progress', (e) =>
        e.partial ? undefined : setLines((l) => [...l, `${new Date(e.at).toLocaleTimeString()}  ${e.text}`].slice(-MAX_LINES)),
      ),
    [api],
  );
  return lines.length === 0 ? (
    <p className="muted small bottom-empty">No agent output yet.</p>
  ) : (
    <pre className="output-log" aria-label="Agent output">
      {lines.join('\n')}
    </pre>
  );
}

export function BottomPanel({ api, useWs }: { api: OrbyteBridge; useWs: WorkspaceStore }) {
  const [view, setView] = useState<View>('terminal');
  const [slot, setSlot] = useState<HTMLElement | null>(null); // terminal tabs and actions render into the header row
  const tabs: Array<[View, string]> = [
    ['terminal', 'Terminal'],
    ['problems', 'Problems'],
    ['output', 'Output'],
  ];
  return (
    <div className="bottom-panel">
      <div className="bottom-head">
        <div className="bottom-switch" role="group" aria-label="Bottom panel view">
          {tabs.map(([v, label]) => (
            <button key={v} type="button" className="bottom-switch-btn" aria-pressed={view === v} onClick={() => setView(v)}>
              {label}
            </button>
          ))}
        </div>
        <div className="bottom-head-slot" ref={setSlot} hidden={view !== 'terminal'} />
      </div>
      <div className="bottom-body" hidden={view !== 'terminal'}>
        <Suspense fallback={<p className="muted">Loading…</p>}>
          <TerminalPane api={api} headSlot={slot} />
        </Suspense>
      </div>
      {view === 'problems' && (
        <div className="bottom-body">
          <Suspense fallback={<p className="muted">Loading…</p>}>
            <ProblemsList useWs={useWs} />
          </Suspense>
        </div>
      )}
      {view === 'output' && (
        <div className="bottom-body">
          <OutputLog api={api} />
        </div>
      )}
    </div>
  );
}
