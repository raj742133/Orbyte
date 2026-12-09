// Which file (and selection) each project's editor is showing, for the composer's "Include open file" chip.
// The Editor publishes; the Assistant reads at send time and passes only the path and line numbers to main,
// which re-reads the file itself through the workspace policy.
import { useSyncExternalStore } from 'react';

export interface ActiveEditor {
  path: string;
  /** 1-based, inclusive; present only when text is selected. */
  startLine?: number;
  endLine?: number;
}

const current = new Map<string, ActiveEditor | null>();
const listeners = new Set<() => void>();

const same = (a: ActiveEditor | null | undefined, b: ActiveEditor | null) =>
  (a ?? null) === b || (!!a && !!b && a.path === b.path && a.startLine === b.startLine && a.endLine === b.endLine);

export function setActiveEditor(projectId: string, value: ActiveEditor | null): void {
  if (same(current.get(projectId), value)) return;
  current.set(projectId, value);
  for (const l of listeners) l();
  for (const c of changeListeners) c(projectId, value);
}

const changeListeners = new Set<(projectId: string, value: ActiveEditor | null) => void>();
/** Every change, with the project it happened in (the Claude Code IDE bridge forwards the latest one). */
export function onActiveEditorChange(cb: (projectId: string, value: ActiveEditor | null) => void): () => void {
  changeListeners.add(cb);
  return () => void changeListeners.delete(cb);
}
export const getActiveEditor = (projectId: string): ActiveEditor | null => current.get(projectId) ?? null;

const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => void listeners.delete(cb);
};
export const useActiveEditor = (projectId: string): ActiveEditor | null => useSyncExternalStore(subscribe, () => getActiveEditor(projectId));

/** The selection as an inclusive line range; a selection ending at column 1 of the next line does not include that line. Null when nothing is selected. */
export function selectionLines(sel: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number } | null): { startLine: number; endLine: number } | null {
  if (!sel || (sel.startLineNumber === sel.endLineNumber && sel.startColumn === sel.endColumn)) return null;
  const end = sel.endColumn === 1 && sel.endLineNumber > sel.startLineNumber ? sel.endLineNumber - 1 : sel.endLineNumber;
  return { startLine: sel.startLineNumber, endLine: Math.max(sel.startLineNumber, end) };
}

/** The composer chip's label: file name and the selected lines, if any. */
export function activeEditorLabel(a: ActiveEditor): string {
  const name = a.path.slice(a.path.lastIndexOf('/') + 1);
  if (a.startLine === undefined) return name;
  return a.endLine !== undefined && a.endLine !== a.startLine ? `${name}:${a.startLine}-${a.endLine}` : `${name}:${a.startLine}`;
}
