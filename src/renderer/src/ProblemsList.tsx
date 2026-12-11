// Problems: Monaco's own diagnostics (TypeScript/JSON/CSS language services) for every open model.
import { useEffect, useState } from 'react';
import * as monaco from './monaco';
import type { WorkspaceStore } from './workspace-store';

interface Problem {
  path: string;
  line: number;
  col: number;
  severity: 'error' | 'warning' | 'info';
  message: string;
}

const sev = (s: monaco.MarkerSeverity): Problem['severity'] =>
  s === monaco.MarkerSeverity.Error ? 'error' : s === monaco.MarkerSeverity.Warning ? 'warning' : 'info';

function collect(): Problem[] {
  return monaco.editor
    .getModelMarkers({})
    .filter((m) => m.resource.scheme === 'orbyte')
    .map((m) => ({
      path: m.resource.path.replace(/^\//, ''),
      line: m.startLineNumber,
      col: m.startColumn,
      severity: sev(m.severity),
      message: m.message,
    }))
    .sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line)
    .slice(0, 500);
}

export function ProblemsList({ useWs }: { useWs: WorkspaceStore }) {
  const [items, setItems] = useState<Problem[]>(collect);
  useEffect(() => {
    const d = monaco.editor.onDidChangeMarkers(() => setItems(collect()));
    setItems(collect());
    return () => d.dispose();
  }, []);
  if (items.length === 0) return <p className="muted small bottom-empty">No problems in open files.</p>;
  return (
    <ul className="problems" aria-label="Problems">
      {items.map((p, i) => (
        <li key={`${p.path}:${p.line}:${p.col}:${i}`}>
          <button type="button" className="problem" data-severity={p.severity} onClick={() => void useWs.getState().openAt(p.path, p.line)}>
            <span className="problem-msg">{p.message}</span>
            <span className="problem-loc">
              {p.path} [{p.line}, {p.col}]
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}
