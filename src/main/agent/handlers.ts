// IPC handlers for the Flight Recorder and approvals. Kept apart from index.ts so tests wire the real thing.
import type { Handlers } from '../ipc/router';
import type { Workspace } from '../workspace';
import type { Recorder } from './recorder';
import type { ApprovalBroker } from './runtime';
import { workspaceKey } from './workspace-key';

/**
 * The chats of one folder. The Chat sidebar is a per-folder tree (each folder, then only its chats), so the list is
 * scoped to the project's workspace: a folder never shows another folder's history. No folder open means no chats.
 * Optional-only request: scopedHandlers strips projectId, so this receives undefined (R52).
 */
export function taskListHandlers(recorder: Recorder, workspace: () => Workspace | null): Pick<Handlers, 'tasks:list'> {
  return {
    'tasks:list': () => {
      const ws = workspace();
      if (!ws) return [];
      const key = workspaceKey(ws.root);
      return recorder.listTasks().filter((t) => t.workspaceId === key);
    },
  };
}

export type AgentChannels = 'tasks:events' | 'tasks:export' | 'tasks:delete' | 'tasks:rename' | 'approvals:pending' | 'approvals:decide';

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
    'approvals:decide': ({ taskId, patchId, decision }) => {
      broker.decide(taskId, patchId, decision);
      return null;
    },
  };
}
