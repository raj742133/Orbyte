// Pure helpers for the session status line (StatusLine.tsx).
import type { TaskRun } from '../../shared/schemas/agent';

export type LineState = 'working' | 'waiting' | 'done' | 'failed';
export interface LineItem {
  projectId: string;
  project: string;
  taskId: string;
  title: string;
  state: LineState;
  at: number;
}

export const SEEN_KEY = 'orbyte:status-seen';
export const loadSeen = (): Record<string, number> => {
  try {
    const v = JSON.parse(localStorage.getItem(SEEN_KEY) ?? '{}') as unknown;
    return v && typeof v === 'object' ? (v as Record<string, number>) : {};
  } catch {
    return {};
  }
};

/** Pure: which chats belong on the line. Finished ones stay until seen (opened) after they last changed, and only for a day. */
export function lineItems(chats: Record<string, TaskRun[] | null>, labelOf: (id: string) => string, seen: Record<string, number>, now = Date.now()): LineItem[] {
  const out: LineItem[] = [];
  for (const [pid, rows] of Object.entries(chats)) {
    for (const t of rows ?? []) {
      const state: LineState | null =
        t.status === 'running' || t.status === 'queued' ? 'working'
        : t.status === 'awaiting-approval' ? 'waiting'
        : (t.status === 'completed' || t.status === 'failed') && (seen[t.id] ?? 0) < t.updatedAt && now - t.updatedAt < 86_400_000 ? (t.status === 'failed' ? 'failed' : 'done')
        : null;
      if (state) out.push({ projectId: pid, project: labelOf(pid), taskId: t.id, title: t.title?.trim() || 'Untitled chat', state, at: t.updatedAt });
    }
  }
  const rank: Record<LineState, number> = { waiting: 0, failed: 1, done: 2, working: 3 };
  return out.sort((a, b) => rank[a.state] - rank[b.state] || b.at - a.at);
}

