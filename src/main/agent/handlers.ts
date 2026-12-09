// IPC handlers for the Flight Recorder and approvals. Kept apart from index.ts so tests wire the real thing.
import type { Handlers } from '../ipc/router';
import type { Workspace } from '../workspace';
import type { Recorder } from './recorder';
import type { ApprovalBroker } from './runtime';
import { workspaceKey } from './workspace-key';
import { AppError } from '../errors';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { listClaudeSessions, searchClaudeSessions } from '../claude-sessions';

/**
 * The chats of one folder. The Chat sidebar is a per-folder tree (each folder, then only its chats), so the list is
 * scoped to the project's workspace: a folder never shows another folder's history. No folder open means no chats.
 * Optional-only request: scopedHandlers strips projectId, so this receives undefined (R52).
 */
export function taskListHandlers(recorder: Recorder, workspace: () => Workspace | null): Pick<Handlers, 'tasks:list' | 'tasks:search' | 'tasks:fork' | 'tasks:external' | 'tasks:searchExternal'> {
  const mine = () => {
    const ws = workspace();
    if (!ws) return [];
    const key = workspaceKey(ws.root);
    return recorder.listTasks().filter((t) => t.workspaceId === key);
  };
  return {
    'tasks:list': mine,
    // Claude Code sessions of this folder started anywhere (a terminal, another app), newest first; resumed with claude --resume.
    'tasks:external': () => {
      const ws = workspace();
      return ws ? listClaudeSessions(join(homedir(), '.claude'), ws.root) : [];
    },
    'tasks:searchExternal': async ({ query }) => {
      const ws = workspace();
      return ws ? searchClaudeSessions(join(homedir(), '.claude'), ws.root, query) : [];
    },
    // Message text of this folder's chats (the user's prompts and the replies), already redacted when recorded.
    'tasks:search': ({ query }) => {
      const q = query.toLowerCase();
      const out: { taskId: string; snippet: string }[] = [];
      for (const t of mine()) {
        for (const text of turnsOf(recorder.events(t.id))) {
          const at = text.toLowerCase().indexOf(q);
          if (at < 0) continue;
          const from = Math.max(0, at - 40);
          out.push({ taskId: t.id, snippet: (from > 0 ? '…' : '') + text.slice(from, at + q.length + 60).replace(/\s+/g, ' ') });
          break;
        }
        if (out.length >= 30) break;
      }
      return out;
    },
    // A new chat in the same folder that starts with a copy of this chat's conversation; the original is untouched.
    'tasks:fork': ({ taskId }) => {
      const src = mine().find((t) => t.id === taskId);
      if (!src) throw new AppError('NOT_FOUND', 'That chat is not in this folder.');
      const events = recorder.events(taskId);
      const first = events.find((e) => e.type === 'task.created');
      const prompt = first ? payloadOf(first).prompt : undefined;
      const fork = recorder.createTask({ workspaceId: src.workspaceId, mode: src.mode, ...(typeof prompt === 'string' ? { prompt } : {}) });
      for (const e of events) {
        if (e === first || (e.type !== 'user.message' && e.type !== 'model.response')) continue;
        recorder.append(fork.id, { type: e.type, summary: e.summary ?? '', payload: payloadOf(e) });
      }
      recorder.renameTask(fork.id, `Fork of ${src.title ?? 'chat'}`.slice(0, 120));
      return recorder.setStatus(fork.id, 'completed');
    },
  };
}

const payloadOf = (e: { redactedPayloadJson: string }): { prompt?: unknown; message?: unknown } => {
  try {
    return JSON.parse(e.redactedPayloadJson) as { prompt?: unknown; message?: unknown };
  } catch {
    return {};
  }
};
function turnsOf(events: ReadonlyArray<{ type: string; redactedPayloadJson: string }>): string[] {
  const out: string[] = [];
  for (const e of events) {
    const p = payloadOf(e);
    if ((e.type === 'task.created' || e.type === 'user.message') && typeof p.prompt === 'string') out.push(p.prompt);
    else if (e.type === 'model.response' && typeof p.message === 'string') out.push(p.message);
  }
  return out;
}

export type AgentChannels = 'tasks:events' | 'tasks:export' | 'tasks:delete' | 'tasks:rename' | 'approvals:pending' | 'approvals:decide' | 'approvals:preview';

export function agentHandlers(recorder: Recorder, broker: ApprovalBroker): Pick<Handlers, AgentChannels> {
  return {
    'tasks:events': ({ taskId }) => recorder.events(taskId),
    'tasks:export': ({ taskId }) => recorder.export(taskId),
    'tasks:delete': ({ taskId }) => recorder.deleteTask(taskId),
    'tasks:rename': ({ taskId, title }) => recorder.renameTask(taskId, title),
    // Only patches that are actually waiting in the broker; the redacted diff comes from the recorder.
    'approvals:pending': () =>
      broker.pending().flatMap(({ taskId, patchId }) => {
        const patch = recorder.patches(taskId).find((p) => p.id === patchId);
        return patch ? [{ taskId, patch }] : [];
      }),
    'approvals:decide': ({ taskId, patchId, decision, keep }) => {
      broker.decide(taskId, patchId, decision === 'approve' && keep ? { keep: [...new Set(keep)] } : decision);
      return null;
    },
    'approvals:preview': ({ taskId, patchId }) => broker.preview(taskId, patchId),
  };
}
