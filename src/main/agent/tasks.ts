// Task runner: starts an agent run with a stored provider and keeps one AbortController per task for cancel.
// Main process only. The renderer sends a provider id and a prompt; the command, auth mode and key never cross IPC.
import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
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
import { createCheckpointStore, revertCheckpoint, type CheckpointStore } from '../patch/checkpoints';
import type { Limiter } from '../limiter';
import { changedPaths, snapshotTree } from './snapshot';
import { buildHandoff, observedFacts } from '../context/injection';
import { attachmentLines, insideRoot, saveAttachments, type AttachmentInput, type SavedAttachment } from './attachments';
import { DIGEST_BUDGET, DIGEST_BUDGET_ANTIGRAVITY, type ContextInjection } from '../../shared/schemas/context';

export type PinnedContext = Pick<ContextInjection, 'text' | 'parts' | 'dropped' | 'flags'> & { missionId: string };

export interface TaskRunnerDeps {
  recorder: Recorder;
  broker: ApprovalBroker;
  provider: (id: string) => Provider;
  workspace: () => Workspace | null;
  /** Builds the model client for a provider. Throws for kinds that cannot run tasks. */
  clientFor: (
    p: Provider,
    ctx: { cwd: string; addDirs?: string[]; onRun: (r: RunReport) => void; onStep: (s: { taskId: string | undefined; text: string; code?: string; partial?: boolean }) => void; model?: string; effort?: string },
  ) => Promise<ModelClient>;
  /** Where attachments are saved (`<userData>/attachments`). Without it a run with attachments is refused. */
  attachmentsDir?: string;
  /** Live progress sink (main -> renderer event). Failures here never affect the run. */
  onProgress?: (e: { taskId: string; text: string; at: number }) => void;
  /** Usage a CLI reported after a run (main -> renderer event). Best-effort. */
  onUsage?: (u: UsageEvent) => void;
  /** First task in a folder per app launch: a main-process confirmation. Declined or absent-and-false blocks the run. */
  confirmWorkspace?: (root: string) => Promise<boolean>;
  /** Notes from enabled skills that match the prompt (untrusted text). Best-effort. */
  skillContext?: (prompt: string) => Promise<{ lines: string[]; names: string[] }>;
  /** Approved project memory for a run (OUC-1). Best-effort except for a constraints-too-large block. */
  /** Best-effort copy of the latest handoff to local/HANDOFF.md for CLIs started outside Orbyte. */
  writeHandoff?: (ws: Workspace, text: string) => Promise<void>;
  /** Creates the shared project memory files on the first run in a folder that has none. Best-effort. */
  ensureMemory?: (ws: Workspace) => Promise<void>;
  /** Records Orbyte-observed facts (never model text) in STATE.md after a run. */
  observe?: (ws: Workspace, facts: string[], taskId?: string) => Promise<boolean>;
  /** OUC-3 (Q4 c): after a completed run that changed files, may ask for an automatic memory draft. Fire-and-forget; the result is only ever a pending proposal. */
  autoDraft?: (ws: Workspace, e: { providerId: string; taskId: string; prompt: string }) => void;
  context?: (ws: Workspace, opts: { budget: number; handoff: { text: string; from: string } | null }) => Promise<ContextInjection>;
  /** Persisted undo checkpoints. Defaults to an in-memory store (tests). */
  checkpoints?: CheckpointStore;
  /** App-wide limit on concurrent runs across projects. A run waits here (queued) until a slot is free. */
  limiter?: Limiter;
  /** A run ended. Structured fields only (never model text), for notifications. Failures here never affect the run. */
  onTaskEnd?: (e: { taskId: string; status: string }) => void;
  maxSteps?: number;
  /** Budgets for autonomous runs (tests lower them). */
  autonomy?: Autonomy;
}

export interface TaskRunner {
  /** `pinnedContext` (OUC-5): memory approved once for a whole mission; used as is, nothing is read from this workspace. */
  start(input: { providerId: string; prompt: string; taskId?: string; model?: string; effort?: string; autonomous?: boolean; pinnedContext?: PinnedContext; attachments?: AttachmentInput[] }): Promise<TaskRun>;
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
export function conversationOf(events: ReadonlyArray<{ type: string; summary?: string; redactedPayloadJson: string }>): string[] {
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
  let cut = lines.length;
  for (let i = lines.length - 1; i >= 0; i--) {
    total += lines[i]!.length;
    if (total > MAX_SEED_CHARS && kept.length > 0) break;
    kept.unshift(lines[i]!.slice(0, MAX_SEED_CHARS));
    cut = i;
  }
  // Turns that no longer fit are condensed to a short outline instead of silently dropped.
  if (cut > 0) {
    const outline = lines
      .slice(0, cut)
      .map((l) => l.replace(/^Earlier, (the user asked|you replied): /, (_m, w: string) => (w === 'you replied' ? 'reply: ' : 'asked: ')).slice(0, 100))
      .join(' | ')
      .slice(0, 1500);
    kept.unshift(`Outline of ${cut} older message(s) not shown in full: ${outline}`);
  }
  // What was actually done to the files, so a different provider knows the state of the work.
  const applied = new Set<string>();
  const rejected = new Set<string>();
  const skills = new Set<string>();
  const direct = new Set<string>();
  for (const e of events) {
    let p: { path?: unknown } = {};
    try {
      p = JSON.parse(e.redactedPayloadJson) as typeof p;
    } catch {
      continue;
    }
    if (e.type === 'patch.applied') {
      const m = /^Applied (.+)$/.exec(e.summary ?? '');
      if (m) applied.add(m[1]!);
    } else if (e.type === 'approval.rejected') {
      const m = /^Rejected (.+)$/.exec(e.summary ?? '');
      if (m) rejected.add(m[1]!);
    } else if (e.type === 'skills.used') {
      const names = (p as { names?: unknown }).names;
      if (Array.isArray(names)) for (const n of names) if (typeof n === 'string') skills.add(n);
    } else if (e.type === 'agent.direct-edit') {
      const ps = (p as { paths?: unknown }).paths;
      if (Array.isArray(ps)) for (const x of ps) if (typeof x === 'string') direct.add(x);
    } else if (e.type === 'task.undone' && typeof p.path === 'string') applied.delete(p.path);
  }
  if (applied.size) kept.push(`Earlier, these files were changed in this chat: ${[...applied].slice(0, 30).join(', ')}`);
  if (direct.size) kept.push(`Earlier, a CLI agent edited these files directly (not through Orbyte patches): ${[...direct].slice(0, 30).join(', ')}`);
  if (rejected.size) kept.push(`Earlier, the user rejected changes to: ${[...rejected].slice(0, 30).join(', ')}`);
  if (skills.size) kept.push(`Earlier, these skills were used: ${[...skills].slice(0, 20).join(', ')}`);
  return kept;
}

export function createTaskRunner(deps: TaskRunnerDeps): TaskRunner {
  const { recorder } = deps;
  const active = new Map<string, { ac: AbortController; done: Promise<void> }>();
  let starting = false;
  const undoing = new Set<string>();
  const confirmedRoots = new Set<string>();
  const checkpoints = deps.checkpoints ?? createCheckpointStore(null);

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
        summary: `${r.cli ?? 'Antigravity CLI'} run ${r.status} in ${(r.durationMs / 1000).toFixed(1)}s`,
        payload: { mode: r.mode, model: r.model, status: r.status, durationMs: r.durationMs, events: r.events, conversationId: r.conversationId },
      });
    } catch {
      /* a recorder failure must not break the run */
    }
  };

  const onStep = (s: { taskId: string | undefined; text: string; code?: string; partial?: boolean }) => {
    if (!s.taskId) return;
    try {
      deps.onProgress?.({ taskId: s.taskId, text: s.text, ...(s.code ? { code: s.code } : {}), ...(s.partial ? { partial: true } : {}), at: Date.now() });
    } catch {
      /* progress is best-effort */
    }
  };

  return {
    async start({ providerId, prompt, taskId, model: modelOverride, effort, autonomous, pinnedContext, attachments }) {
      const ws = deps.workspace();
      if (!ws) throw new AppError('NO_WORKSPACE', 'Open a folder before running a task');
      // One run at a time: approvals and the CLI's own conversation state are per run, and the machine is small.
      if (active.size > 0 || starting) throw new AppError('BUSY', 'A task is already running. Cancel it or wait for it to finish.');
      starting = true;
      let savedDir: string | undefined;
      try {
        const provider = deps.provider(providerId);
        if (!provider.enabled) throw new AppError('PROVIDER_FAILED', 'This provider is disabled');
        const rootKey = ws.root.toLowerCase();
        if (deps.confirmWorkspace && !confirmedRoots.has(rootKey)) {
          if (!(await deps.confirmWorkspace(ws.root))) throw new AppError('VALIDATION', 'Task not started: you did not confirm running the agent in this folder.');
          confirmedRoots.add(rootKey);
        }
        if (!pinnedContext && (provider.kind === 'claude-code' || provider.kind === 'agent-cli')) await deps.ensureMemory?.(ws).catch((e: unknown) => console.warn('[orbyte] memory setup skipped:', e instanceof Error ? e.message : String(e)));
        // Attachments (images, or frames taken from a video): only CLI agents can look at files, so others are refused up front.
        let saved: SavedAttachment[] = [];
        const addDirs: string[] = [];
        if (attachments?.length) {
          if (provider.kind !== 'claude-code' && provider.kind !== 'agent-cli') throw new AppError('VALIDATION', 'This provider cannot look at images. Choose Claude Code or Antigravity to attach images.');
          if (!deps.attachmentsDir) throw new AppError('VALIDATION', 'Attachments are not available in this build');
          const set = await saveAttachments(deps.attachmentsDir, attachments);
          savedDir = set.dir;
          saved = set.files;
          addDirs.push(set.dir);
        }
        // Earlier attachments of this chat that are still on disk stay readable for follow-ups ("what about the second screenshot?").
        let earlierFiles: SavedAttachment[] = [];
        if (taskId && deps.attachmentsDir) {
          try {
            for (const e of recorder.events(taskId)) {
              if (e.type !== 'attachments.added') continue;
              const files = (JSON.parse(e.redactedPayloadJson) as { files?: SavedAttachment[] }).files ?? [];
              for (const f of files) if (typeof f.path === 'string' && insideRoot(deps.attachmentsDir, f.path) && existsSync(f.path)) earlierFiles.push(f);
            }
            earlierFiles = earlierFiles.slice(-24);
            for (const f of earlierFiles) {
              const d = dirname(f.path);
              if (!addDirs.includes(d)) addDirs.push(d);
            }
          } catch {
            earlierFiles = [];
          }
        }
        const model = await deps.clientFor(provider, { cwd: ws.root, onRun, onStep, model: modelOverride, effort, ...(addDirs.length ? { addDirs } : {}) });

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
        if (saved.length) {
          recorder.append(task.id, { type: 'attachments.added', summary: `Attached ${saved.length} image${saved.length === 1 ? '' : 's'}`, payload: { files: saved.map((f) => ({ name: f.name, path: f.path, ...(f.source ? { source: f.source } : {}), ...(f.at !== undefined ? { at: f.at } : {}) })) } });
          seed = [...attachmentLines(saved), ...(seed ?? [])];
        }
        if (earlierFiles.length) seed = [...(seed ?? []), ...attachmentLines(earlierFiles, { earlier: true })];
        try {
          const sc = await deps.skillContext?.(prompt);
          if (sc?.names.length) {
            seed = [...sc.lines, ...(seed ?? [])];
            recorder.append(task.id, { type: 'skills.used', summary: `Used skills: ${sc.names.join(', ')}`, payload: { names: sc.names } });
          }
        } catch {
          /* skills are optional context; a failure must not stop the run */
        }
        // Project memory (OUC-1): approved context for CLI providers. Never stops a run, except when the user's constraints cannot fit.
        if (pinnedContext) {
          if (pinnedContext.text) seed = [pinnedContext.text, ...(seed ?? [])];
          recorder.append(task.id, {
            type: 'context.supplied',
            summary: `Project memory sent (pinned for mission ${pinnedContext.missionId}): ${pinnedContext.parts.map((p) => p.name).join(', ') || 'nothing'}`,
            payload: { providerKind: provider.kind, parts: pinnedContext.parts, dropped: pinnedContext.dropped, flags: pinnedContext.flags, chars: pinnedContext.text.length, pinned: true, missionId: pinnedContext.missionId },
          });
        } else if (deps.context && (provider.kind === 'claude-code' || provider.kind === 'agent-cli')) {
          try {
            let handoff: { text: string; from: string } | null = null;
            const me = workspaceKey(ws.root);
            let prev: { id: string; title: string; status: string } | undefined;
            if (taskId) {
              const last = recorder.events(taskId).filter((e) => e.type === 'context.supplied').pop();
              let lastKind = '';
              try {
                lastKind = (JSON.parse(last?.redactedPayloadJson ?? '{}') as { providerKind?: string }).providerKind ?? '';
              } catch {
                /* no earlier record */
              }
              if (lastKind && lastKind !== provider.kind) prev = { id: taskId, title: recorder.getTask(taskId).title ?? 'Previous run', status: recorder.getTask(taskId).status };
            } else {
              const t = recorder.listTasks(50).find((x) => x.id !== task.id && x.workspaceId === me && ['completed', 'failed', 'cancelled', 'interrupted'].includes(x.status));
              if (t) prev = { id: t.id, title: t.title ?? 'Previous chat', status: t.status };
            }
            if (prev) {
              const text = buildHandoff({ taskId: prev.id, title: prev.title, status: prev.status, events: recorder.events(prev.id) });
              handoff = { text, from: prev.title };
              void deps.writeHandoff?.(ws, text).catch(() => undefined);
            }
            const inj = await deps.context(ws, { budget: provider.kind === 'agent-cli' ? DIGEST_BUDGET_ANTIGRAVITY : DIGEST_BUDGET, handoff });
            if (inj.blocked) {
              // A new chat must not be left behind with no run: close it as failed with the reason.
              if (!taskId) recorder.setStatus(task.id, 'failed', { type: 'error', summary: inj.blocked });
              throw new AppError('VALIDATION', inj.blocked);
            }
            if (inj.text) seed = [inj.text, ...(seed ?? [])];
            if (inj.parts.length || inj.flags.length) {
              recorder.append(task.id, {
                type: 'context.supplied',
                summary: `Project memory sent: ${inj.parts.map((p) => p.name).join(', ') || 'nothing'}`,
                payload: { providerKind: provider.kind, parts: inj.parts, dropped: inj.dropped, flags: inj.flags, chars: inj.text.length, handoffFrom: inj.handoffFrom },
              });
            }
            if (inj.flags.some((f) => f.includes('changed outside'))) {
              recorder.append(task.id, { type: 'context.external-change', summary: 'Project memory changed outside Orbyte', payload: { flags: inj.flags } });
            }
          } catch (e) {
            if (e instanceof AppError && e.code === 'VALIDATION') throw e;
            /* project memory is optional context; any other failure must not stop the run */
          }
        }
        const ac = new AbortController();
        const engine = createPatchEngine(ws);
        const runtime = createAgentRuntime({
          engine,
          recorder,
          model,
          broker: deps.broker,
          maxSteps: deps.maxSteps,
          ...(autonomous ? { autonomy: deps.autonomy ?? DEFAULT_AUTONOMY } : {}),
          onApplied: (id) => {
            const p = engine.get(id);
            const persisted = checkpoints.add(task.id, { path: p.path, before: p.before, newHash: p.newHash });
            if (!persisted) {
              try {
                recorder.append(task.id, { type: 'checkpoint.not-persisted', summary: `Undo for ${p.path} lasts until the app restarts`, payload: { path: p.path } });
              } catch {
                /* informational */
              }
            }
          },
        });
        const lim = deps.limiter;
        const queued = Boolean(lim && lim.running >= lim.max);
        if (queued) {
          try {
            recorder.setStatus(task.id, 'queued', { type: 'task.status', summary: 'Queued: waiting for a free agent slot' });
          } catch {
            /* informational */
          }
        }
        const done = (lim ? lim.acquire(ac.signal) : Promise.resolve(() => {}))
          .then(
            async (release) => {
              const before = await snapshotTree(ws.root).catch(() => null);
              const evCount = recorder.events(task.id).length;
              try {
                await runtime.run(task.id, prompt, ac.signal, seed);
              } finally {
                release();
                // Files the CLI changed itself (not through an Orbyte patch) are recorded so a later provider knows.
                try {
                  if (before) {
                    const applied = new Set<string>();
                    for (const e of recorder.events(task.id).slice(evCount)) {
                      const m = e.type === 'patch.applied' ? /^Applied (.+)$/.exec(e.summary ?? '') : null;
                      if (m) applied.add(m[1]!.split('\\').join('/'));
                    }
                    const afterSnap = await snapshotTree(ws.root);
                    const partial = !!(before.truncated || afterSnap.truncated);
                    const direct = changedPaths(before, afterSnap).filter((p) => !applied.has(p));
                    if (direct.length || partial) {
                      const note = partial ? ' (large folder: only the first files were compared, so this list may be incomplete)' : '';
                      recorder.append(task.id, { type: 'agent.direct-edit', summary: `Changed outside Orbyte: ${direct.slice(0, 5).join(', ') || 'none found'}${note}`, payload: { paths: direct.slice(0, 30), partial } });
                    }
                  }
                } catch {
                  /* detection is best-effort */
                }
              }
            },
            () => {
              // Cancelled while queued: nothing ran.
              try {
                recorder.setStatus(task.id, 'cancelled');
              } catch {
                /* recorder unavailable */
              }
            },
          )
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
            let endStatus = '';
            try {
              endStatus = recorder.getTask(task.id).status;
              deps.onTaskEnd?.({ taskId: task.id, status: endStatus });
            } catch {
              /* notification is best-effort */
            }
            // Live memory: after every CLI run, refresh local/HANDOFF.md and record Orbyte-observed facts in STATE.md.
            // Mission workers are skipped (their folder is a worktree and the mission owns the memory). Never affects the run.
            if (!pinnedContext && (provider.kind === 'claude-code' || provider.kind === 'agent-cli') && ['completed', 'failed', 'cancelled', 'interrupted'].includes(endStatus)) {
              try {
                const src = { taskId: task.id, title: recorder.getTask(task.id).title ?? 'Chat', status: endStatus, events: recorder.events(task.id) };
                void deps.writeHandoff?.(ws, buildHandoff(src)).catch((e: unknown) => console.warn('[orbyte] handoff refresh failed:', e instanceof Error ? e.message : String(e)));
                const facts = observedFacts({ ...src, at: new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC' });
                if (endStatus === 'completed' && facts.some((f) => f.includes('files changed:'))) deps.autoDraft?.(ws, { providerId, taskId: task.id, prompt });
                void deps.observe?.(ws, facts, task.id).then((ok) => { if (!ok) console.warn('[orbyte] observed fact not recorded (memory off, unapproved or edited outside Orbyte)'); }).catch((e: unknown) => console.warn('[orbyte] observe failed:', e instanceof Error ? e.message : String(e)));
              } catch {
                /* best-effort */
              }
            }
          });
        active.set(task.id, { ac, done });
        return recorder.getTask(task.id);
      } catch (e) {
        if (savedDir) void rm(savedDir, { recursive: true, force: true }).catch(() => undefined);
        throw e;
      } finally {
        starting = false;
      }
    },
    async undo(taskId) {
      if (active.has(taskId)) throw new AppError('BUSY', 'Wait for the run to finish or cancel it before undoing');
      if (undoing.has(taskId)) throw new AppError('BUSY', 'An undo is already in progress for this chat');
      const task = recorder.getTask(taskId); // NOT_FOUND for an unknown chat
      const ws = deps.workspace();
      if (!ws) throw new AppError('NO_WORKSPACE', 'Open the folder of this chat before undoing');
      if (task.workspaceId !== workspaceKey(ws.root)) throw new AppError('VALIDATION', 'That chat belongs to a different folder');
      undoing.add(taskId);
      try {
        let undone = 0;
        let skipped = 0;
        for (const cp of checkpoints.list(taskId)) {
          try {
            await revertCheckpoint(ws, cp);
            checkpoints.remove(cp.id);
            recorder.append(taskId, { type: 'task.undone', summary: `Reverted ${cp.path}`, payload: { path: cp.path } });
            undone++;
          } catch (e) {
            skipped++; // not reverted: keep it so a later undo can retry
            recorder.append(taskId, { type: 'task.undone', summary: `Left ${cp.path}: ${e instanceof Error ? e.message : String(e)}`, payload: { skipped: true } });
          }
        }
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
