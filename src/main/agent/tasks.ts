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
import { createAgentRuntime, DEFAULT_AUTONOMY, type ApprovalBroker, type Autonomy, type ModelClient } from './runtime';
import type { PatchEngine } from '../patch/engine';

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
  /** First task in a folder per app launch: a main-process confirmation. Declined or absent-and-false blocks the run. */
  confirmWorkspace?: (root: string) => Promise<boolean>;
  maxSteps?: number;
  /** Budgets for autonomous runs (tests lower them). */
  autonomy?: Autonomy;
}

export interface TaskRunner {
  start(input: { providerId: string; prompt: string; taskId?: string; model?: string; effort?: string; autonomous?: boolean }): Promise<TaskRun>;
  /** Reverts the chat's applied patches, newest first. Files edited since are left alone and counted as skipped. */
  undo(taskId: string): Promise<{ undone: number; skipped: number }>;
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
  let starting = false;
  const undoing = new Set<string>();
  const confirmedRoots = new Set<string>();
  /** Checkpoints per chat: the engine that holds each applied patch's prior content. In memory only. */
  const checkpoints = new Map<string, Array<{ engine: PatchEngine; id: string }>>();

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
    async start({ providerId, prompt, taskId, model: modelOverride, effort, autonomous }) {
      const ws = deps.workspace();
      if (!ws) throw new AppError('NO_WORKSPACE', 'Open a folder before running a task');
      // One run at a time: approvals and the CLI's own conversation state are per run, and the machine is small.
      if (active.size > 0 || starting) throw new AppError('BUSY', 'A task is already running. Cancel it or wait for it to finish.');
      starting = true;
      try {
        const provider = deps.provider(providerId);
        if (!provider.enabled) throw new AppError('PROVIDER_FAILED', 'This provider is disabled');
        const rootKey = ws.root.toLowerCase();
        if (deps.confirmWorkspace && !confirmedRoots.has(rootKey)) {
          if (!(await deps.confirmWorkspace(ws.root))) throw new AppError('VALIDATION', 'Task not started: you did not confirm running the agent in this folder.');
          confirmedRoots.add(rootKey);
        }
        const model = await deps.clientFor(provider, { cwd: ws.root, onRun, onStep, model: modelOverride, effort });

        let task: TaskRun;
        let seed: string[] | undefined;
        if (taskId) {
          // Follow-up in an existing chat: the earlier turns become context, the new prompt is recorded on the same task.
          task = recorder.getTask(taskId);
          if (undoing.has(taskId)) throw new AppError('BUSY', 'This chat is being undone. Wait for it to finish.');
          if (task.workspaceId !== workspaceKey(ws.root)) throw new AppError('VALIDATION', 'That chat belongs to a different folder');
          seed = conversationOf(recorder.events(taskId));
          recorder.append(taskId, { type: 'user.message', summary: 'Follow-up', payload: { prompt } });
        } else {
          task = recorder.createTask({ workspaceId: workspaceKey(ws.root), prompt, ...(autonomous ? { mode: 'autonomous' as const } : {}) });
        }
        const ac = new AbortController();
        const engine = createPatchEngine(ws);
        const cps = checkpoints.get(task.id) ?? [];
        checkpoints.set(task.id, cps);
        const runtime = createAgentRuntime({
          engine,
          recorder,
          model,
          broker: deps.broker,
          maxSteps: deps.maxSteps,
          ...(autonomous ? { autonomy: deps.autonomy ?? DEFAULT_AUTONOMY } : {}),
          onApplied: (id) => cps.push({ engine, id }),
        });
        const done = runtime
          .run(task.id, prompt, ac.signal, seed)
            .catch(() => {
            // run() records its own failures; if even that failed, do not leave the chat stuck at 'running'.
            try {
              recorder.setStatus(task.id, 'failed');
            } catch {
              /* recorder unavailable */
            }
          })
          .then(() => {
            active.delete(task.id);
          });
        active.set(task.id, { ac, done });
        return recorder.getTask(task.id);
      } finally {
        starting = false;
      }
    },
    async undo(taskId) {
      if (active.has(taskId)) throw new AppError('BUSY', 'Wait for the run to finish or cancel it before undoing');
      if (undoing.has(taskId)) throw new AppError('BUSY', 'An undo is already in progress for this chat');
      recorder.getTask(taskId); // NOT_FOUND for an unknown chat
      undoing.add(taskId);
      try {
      let undone = 0;
      let skipped = 0;
      const kept: { engine: PatchEngine; id: string }[] = [];
      for (const cp of [...(checkpoints.get(taskId) ?? [])].reverse()) {
        const { engine, id } = cp;
        try {
          const p = await engine.revert(id);
          recorder.append(taskId, { type: 'task.undone', summary: `Reverted ${p.path}`, payload: { path: p.path } });
          undone++;
        } catch (e) {
          skipped++;
          kept.unshift(cp); // not reverted: keep it so a later undo can retry
          recorder.append(taskId, { type: 'task.undone', summary: `Left ${engine.get(id).path}: ${e instanceof Error ? e.message : String(e)}`, payload: { skipped: true } });
        }
      }
      if (kept.length) checkpoints.set(taskId, kept);
      else checkpoints.delete(taskId);
      return { undone, skipped };
      } finally {
        undoing.delete(taskId);
      }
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

export function taskRunHandlers(runner: TaskRunner): Pick<Handlers, 'tasks:run' | 'tasks:cancel' | 'tasks:undo'> {
  return {
    'tasks:run': (req) => runner.start(req),
    'tasks:cancel': ({ taskId }) => runner.cancel(taskId),
    'tasks:undo': ({ taskId }) => runner.undo(taskId),
  };
}
