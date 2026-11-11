// Task runner: starts an agent run with a stored provider and keeps one AbortController per task for cancel.
// Main process only. The renderer sends a provider id and a prompt; the command, auth mode and key never cross IPC.
import { createHash } from 'node:crypto';
import { AppError } from '../errors';
import { createPatchEngine } from '../patch/engine';
import type { Workspace } from '../workspace';
import type { Handlers } from '../ipc/router';
import type { Provider } from '../../shared/schemas/providers';
import type { TaskRun } from '../../shared/schemas/domain';
import type { RunReport } from '../providers/agent-cli';
import type { UsageEvent } from '../../shared/ipc/api';
import type { Recorder } from './recorder';
import { createAgentRuntime, type ApprovalBroker, type ModelClient } from './runtime';

export interface TaskRunnerDeps {
  recorder: Recorder;
  broker: ApprovalBroker;
  provider: (id: string) => Provider;
  workspace: () => Workspace | null;
  /** Builds the model client for a provider. Throws for kinds that cannot run tasks. */
  clientFor: (
    p: Provider,
    ctx: { cwd: string; onRun: (r: RunReport) => void; onStep: (s: { taskId: string | undefined; text: string }) => void; model?: string; effort?: string },
  ) => Promise<ModelClient>;
  /** Live progress sink (main -> renderer event). Failures here never affect the run. */
  onProgress?: (e: { taskId: string; text: string; at: number }) => void;
  /** Usage a CLI reported after a run (main -> renderer event). Best-effort. */
  onUsage?: (u: UsageEvent) => void;
  maxSteps?: number;
}

export interface TaskRunner {
  start(input: { providerId: string; prompt: string; taskId?: string; model?: string; effort?: string }): Promise<TaskRun>;
  cancel(taskId: string): { cancelled: boolean };
  /** Aborts every run and resolves when they have all finished (their process trees are killed). */
  cancelAll(): Promise<void>;
  readonly count: number;
  /** Resolves when the task's run has finished (tests and shutdown). */
  settled(taskId: string): Promise<void>;
}

/** The recorder keys tasks by workspace without storing the local path. */
const workspaceKey = (root: string) => createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0, 16);

const MAX_SEED_CHARS = 12_000;

/** Earlier prompts and replies of a chat as context lines, newest kept when over the size cap. */
export function conversationOf(events: ReadonlyArray<{ type: string; redactedPayloadJson: string }>): string[] {
  const lines: string[] = [];
  for (const e of events) {
    let p: { prompt?: unknown; message?: unknown } = {};
    try {
      p = JSON.parse(e.redactedPayloadJson) as typeof p;
    } catch {
      continue;
    }
    if ((e.type === 'task.created' || e.type === 'user.message') && typeof p.prompt === 'string') lines.push(`Earlier, the user asked: ${p.prompt}`);
    else if (e.type === 'model.response' && typeof p.message === 'string' && p.message) lines.push(`Earlier, you replied: ${p.message}`);
  }
  let total = 0;
  const kept: string[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    total += lines[i]!.length;
    if (total > MAX_SEED_CHARS && kept.length > 0) break;
    kept.unshift(lines[i]!.slice(0, MAX_SEED_CHARS));
  }
  return kept;
}

export function createTaskRunner(deps: TaskRunnerDeps): TaskRunner {
  const { recorder } = deps;
  const active = new Map<string, { ac: AbortController; done: Promise<void> }>();

  const onRun = (r: RunReport) => {
    if (r.usage) {
      try {
        deps.onUsage?.(r.usage);
      } catch {
        /* usage display is best-effort */
      }
    }
    if (!r.taskId) return;
    try {
      recorder.append(r.taskId, {
        type: 'provider.run',
        summary: `${r.cli ?? 'Antigravity CLI'} (${r.mode}) ${r.status} in ${(r.durationMs / 1000).toFixed(1)}s`,
        payload: { mode: r.mode, model: r.model, status: r.status, durationMs: r.durationMs, events: r.events, conversationId: r.conversationId },
      });
    } catch {
      /* a recorder failure must not break the run */
    }
  };

  const onStep = (s: { taskId: string | undefined; text: string }) => {
    if (!s.taskId) return;
    try {
      deps.onProgress?.({ taskId: s.taskId, text: s.text, at: Date.now() });
    } catch {
      /* progress is best-effort */
    }
  };

  return {
    async start({ providerId, prompt, taskId, model: modelOverride, effort }) {
      const ws = deps.workspace();
      if (!ws) throw new AppError('NO_WORKSPACE', 'Open a folder before running a task');
      // One run at a time: approvals and the CLI's own conversation state are per run, and the machine is small.
      if (active.size > 0) throw new AppError('BUSY', 'A task is already running. Cancel it or wait for it to finish.');
      const provider = deps.provider(providerId);
      if (!provider.enabled) throw new AppError('PROVIDER_FAILED', 'This provider is disabled');
      const model = await deps.clientFor(provider, { cwd: ws.root, onRun, onStep, model: modelOverride, effort });

      let task: TaskRun;
      let seed: string[] | undefined;
      if (taskId) {
        // Follow-up in an existing chat: the earlier turns become context, the new prompt is recorded on the same task.
        task = recorder.getTask(taskId);
        if (task.workspaceId !== workspaceKey(ws.root)) throw new AppError('VALIDATION', 'That chat belongs to a different folder');
        seed = conversationOf(recorder.events(taskId));
        recorder.append(taskId, { type: 'user.message', summary: 'Follow-up', payload: { prompt } });
      } else {
        task = recorder.createTask({ workspaceId: workspaceKey(ws.root), prompt });
      }
      const ac = new AbortController();
      const runtime = createAgentRuntime({ engine: createPatchEngine(ws), recorder, model, broker: deps.broker, maxSteps: deps.maxSteps });
      const done = runtime
        .run(task.id, prompt, ac.signal, seed)
        .catch(() => undefined) // run() records its own failures
        .then(() => {
          active.delete(task.id);
        });
      active.set(task.id, { ac, done });
      return recorder.getTask(task.id);
    },
    cancel(taskId) {
      const t = active.get(taskId);
      if (!t) return { cancelled: false };
      t.ac.abort();
      return { cancelled: true };
    },
    async cancelAll() {
      const runs = [...active.values()];
      for (const t of runs) t.ac.abort();
      await Promise.all(runs.map((t) => t.done));
    },
    get count() {
      return active.size;
    },
    settled: (taskId) => active.get(taskId)?.done ?? Promise.resolve(),
  };
}

export function taskRunHandlers(runner: TaskRunner): Pick<Handlers, 'tasks:run' | 'tasks:cancel'> {
  return {
    'tasks:run': (req) => runner.start(req),
    'tasks:cancel': ({ taskId }) => runner.cancel(taskId),
  };
}
