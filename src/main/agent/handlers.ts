// IPC handlers for the Flight Recorder and approvals. Kept apart from index.ts so tests wire the real thing.
import type { Handlers } from '../ipc/router';
import type { Recorder } from './recorder';
import type { ApprovalBroker } from './runtime';

export type AgentChannels = 'tasks:list' | 'tasks:events' | 'tasks:export' | 'tasks:delete' | 'tasks:rename' | 'approvals:pending' | 'approvals:decide';

export function agentHandlers(recorder: Recorder, broker: ApprovalBroker): Pick<Handlers, AgentChannels> {
  return {
    'tasks:list': () => recorder.listTasks(),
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
