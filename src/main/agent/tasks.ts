// Task runner: starts an agent run with a stored provider and keeps one AbortController per task for cancel.
// Main process only. The renderer sends a provider id and a prompt; the command, auth mode and key never cross IPC.
import { workspaceKey } from './workspace-key';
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
import { buildHandoff, buildSwitchHandoff, isOrbyteOwn, KIND_NAME, lastRunKind, observedFacts } from '../context/injection';
import { DEFAULT_FRONTEND_PATTERNS, mentionedPaths, routeTurn, type RouteDecision } from './route';
import type { TaskActiveFile, TaskAutoRoute } from '../../shared/schemas/agent';
import { activeFileContext } from './active-file';
import { attachmentLines, insideRoot, saveAttachments, type AttachmentInput, type SavedAttachment } from './attachments';
import { DIGEST_BUDGET, DIGEST_BUDGET_ANTIGRAVITY, type ContextInjection } from '../../shared/schemas/context';
import { COMPACT_INPUT_CHARS, COMPACT_PROMPT, lastCompaction, messageCount, pendingNativeFork, shouldAutoCompact } from './chat-history';

export type PinnedContext = Pick<ContextInjection, 'text' | 'parts' | 'dropped' | 'flags'> & { missionId: string };

export interface TaskRunnerDeps {
  recorder: Recorder;
  broker: ApprovalBroker;
  provider: (id: string) => Provider;
  workspace: () => Workspace | null;
  /** Builds the model client for a provider. Throws for kinds that cannot run tasks. */
  clientFor: (
    p: Provider,
    ctx: {
      cwd: string;
      addDirs?: string[];
      onRun: (r: RunReport) => void;
      onStep: (s: { taskId: string | undefined; text: string; code?: string; partial?: boolean }) => void;
      model?: string;
      effort?: string;
      /** Claude Code only: the fork's first turn resumes the parent's session with --fork-session; `fallback` is the seeded transcript if that fails. */
      resume?: { sessionId: string; fallback: string[] };
    },
  ) => Promise<ModelClient>;
  /** Auto-compaction settings, read per run. Absent: chats are never compacted automatically. */
  compaction?: () => { auto: boolean; percent: number };
  /** One-shot, no-tools text job with a provider (the compaction summary). Returns the reply text. */
  summarize?: (p: Provider, job: { cwd: string; prompt: string; history: string[]; model?: string; signal: AbortSignal }) => Promise<string>;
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
  /** Folder and relative paths of the Orbyte patches a run applied (after the run). Lets main refresh the To-dos / Draw panels. */
  onPatchesApplied?: (e: { root: string; paths: string[] }) => void;
  maxSteps?: number;
  /** Budgets for autonomous runs (tests lower them). */
  autonomy?: Autonomy;
}

export interface TaskRunner {
  /** `pinnedContext` (OUC-5): memory approved once for a whole mission; used as is, nothing is read from this workspace. */
  start(input: { providerId: string; prompt: string; taskId?: string; model?: string; effort?: string; autonomous?: boolean; pinnedContext?: PinnedContext; attachments?: AttachmentInput[]; autoRoute?: TaskAutoRoute; activeFile?: TaskActiveFile }): Promise<TaskRun>;
  /** Reverts the chat's applied patches, newest first. Files edited since are left alone and counted as skipped. */
  undo(taskId: string): Promise<{ undone: number; skipped: number }>;
  cancel(taskId: string): { cancelled: boolean };
  /** "Compact now": summarizes the chat so far with this provider and records it; later turns are seeded with the summary. */
  compact(input: { taskId: string; providerId: string; model?: string }): Promise<{ compacted: boolean; messages: number }>;
  /** Aborts every run and resolves when they have all finished (their process trees are killed). */
  cancelAll(): Promise<void>;
  readonly count: number;
  /** Resolves when the task's run has finished (tests and shutdown). */
  settled(taskId: string): Promise<void>;
}

/** The recorder keys tasks by workspace without storing the local path. */

const MAX_SEED_CHARS = 12_000;

/**
 * Earlier prompts and replies of a chat as context lines, newest kept when over the size cap. With `currentKind`, a reply
 * written by the other agent of the chat is labelled with its name instead of "you" (it was not this agent's answer).
 */
export function conversationOf(events: ReadonlyArray<{ type: string; summary?: string; redactedPayloadJson: string }>, currentKind?: string, opts: { maxChars?: number } = {}): string[] {
  const maxChars = opts.maxChars ?? MAX_SEED_CHARS;
  let lines: string[] = [];
  let runKind = '';
  let sideQuote: string | null = null;
  for (const e of events) {
    let p: { prompt?: unknown; message?: unknown; kind?: unknown; quote?: unknown } = {};
    try {
      p = JSON.parse(e.redactedPayloadJson) as typeof p;
    } catch {
      continue;
    }
    if (e.type === 'provider.run' && typeof p.kind === 'string') runKind = p.kind;
    if (e.type === 'chat.side') sideQuote = typeof p.quote === 'string' ? p.quote : '';
    if ((e.type === 'task.created' || e.type === 'user.message') && typeof p.prompt === 'string') lines.push(`Earlier, the user asked: ${p.prompt}`);
    else if (e.type === 'model.response' && typeof p.message === 'string' && p.message) {
      const other = currentKind && runKind && runKind !== currentKind ? KIND_NAME[runKind] : undefined;
      lines.push(other ? `Earlier, ${other} (the other agent in this chat) replied: ${p.message}` : `Earlier, you replied: ${p.message}`);
    }
  }
  // Compacted chat: the summarized messages are replaced by their summary (the user still sees the full history).
  const compacted = lastCompaction(events);
  if (compacted) {
    lines = [`Summary of the earlier conversation (${compacted.covered} message${compacted.covered === 1 ? '' : 's'}, compacted to save context): ${compacted.summary}`, ...lines.slice(compacted.covered)];
  }
  if (sideQuote !== null) {
    lines.push(
      sideQuote
        ? `This is a side chat. The user wants to ask a side question about this part of the conversation, without continuing the main thread: """${sideQuote.slice(0, 4000)}""" Answer the side question briefly.`
        : 'This is a side chat. The user wants to ask a side question about the conversation above, without continuing the main thread. Answer the side question briefly.',
    );
  }
  let total = 0;
  const kept: string[] = [];
  let cut = lines.length;
  for (let i = lines.length - 1; i >= 0; i--) {
    total += lines[i]!.length;
    if (total > maxChars && kept.length > 0) break;
    kept.unshift(lines[i]!.slice(0, maxChars));
    cut = i;
  }
  // Turns that no longer fit are condensed to a short outline instead of silently dropped.
  if (cut > 0) {
    const outline = lines
      .slice(0, cut)
      .map((l) => l.replace(/^Earlier, (the user asked|you replied|[A-Za-z ]+ \(the other agent in this chat\) replied): /, (_m, w: string) => (w === 'the user asked' ? 'asked: ' : 'reply: ')).slice(0, 100))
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
      if (Array.isArray(ps)) for (const x of ps) if (typeof x === 'string' && !isOrbyteOwn(x)) direct.add(x);
    } else if (e.type === 'task.undone' && typeof p.path === 'string') applied.delete(p.path);
  }
  if (applied.size) kept.push(`Earlier, these files were changed in this chat: ${[...applied].slice(0, 30).join(', ')}`);
  if (direct.size) kept.push(`Earlier, a CLI agent edited these files directly (not through Orbyte patches): ${[...direct].slice(0, 30).join(', ')}`);
  if (rejected.size) kept.push(`Earlier, the user rejected changes to: ${[...rejected].slice(0, 30).join(', ')}`);
  if (skills.size) kept.push(`Earlier, these skills were used: ${[...skills].slice(0, 20).join(', ')}`);
  return kept;
}

/** Files changed (approved patches and direct CLI edits) during the chat's last two turns, newest last. */
export function recentChangedFiles(events: ReadonlyArray<{ type: string; summary?: string; redactedPayloadJson: string }>): string[] {
  const starts: number[] = [];
  events.forEach((e, i) => {
    if (e.type === 'task.created' || e.type === 'user.message') starts.push(i);
  });
  const from = starts.length >= 2 ? starts[starts.length - 2]! : 0;
  const out = new Set<string>();
  for (const e of events.slice(from)) {
    if (e.type === 'patch.applied') {
      const m = /^Applied (.+)$/.exec(e.summary ?? '');
      if (m) out.add(m[1]!.split('\\').join('/'));
    } else if (e.type === 'agent.direct-edit') {
      try {
        const ps = (JSON.parse(e.redactedPayloadJson) as { paths?: unknown }).paths;
        if (Array.isArray(ps)) for (const x of ps) if (typeof x === 'string') out.add(x.split('\\').join('/'));
      } catch {
        /* summary only */
      }
    }
  }
  return [...out].slice(-30);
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
        payload: {
          mode: r.mode,
          model: r.model,
          status: r.status,
          durationMs: r.durationMs,
          events: r.events,
          conversationId: r.conversationId,
          ...(r.kind ? { kind: r.kind } : {}),
          ...(r.effort ? { effort: r.effort } : {}),
          // Per-chat context usage for auto-compaction (numbers only). Key names avoid "token": the recorder redacts those.
          ...(r.usage?.contextTokens ? { contextUsed: r.usage.contextTokens } : {}),
          ...(r.usage?.inputTokens ? { inputUsed: r.usage.inputTokens } : {}),
          ...(r.usage?.contextWindow ? { contextWindow: r.usage.contextWindow } : {}),
        },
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

  /**
   * Summarizes a chat's conversation (everything in `events`) with `provider` and records a `context.compacted` event:
   * later turns are seeded with the summary instead of the summarized messages. The summary is model text (untrusted)
   * and is only ever shown and seeded as text. Returns null when cancelled or when it failed (the failure is recorded).
   */
  const summarizeChat = async (
    provider: Provider,
    events: ReturnType<Recorder['events']>,
    o: { cwd: string; model?: string | undefined; signal: AbortSignal; auto: boolean; usage?: { tokens: number; window: number } | null; taskId: string },
  ): Promise<{ summary: string; covered: number } | null> => {
    if (!deps.summarize) return null;
    const covered = messageCount(events);
    const before = lastCompaction(events)?.covered ?? 0;
    try {
      deps.onProgress?.({ taskId: o.taskId, text: 'Compacting the conversation…', at: Date.now() });
    } catch {
      /* progress is best-effort */
    }
    try {
      const text = await deps.summarize(provider, { cwd: o.cwd, prompt: COMPACT_PROMPT, history: conversationOf(events, provider.kind, { maxChars: COMPACT_INPUT_CHARS }), ...(o.model ? { model: o.model } : {}), signal: o.signal });
      if (o.signal.aborted) return null;
      const summary = text.trim().slice(0, 8000);
      if (!summary) throw new Error('The summary was empty');
      const n = covered - before;
      recorder.append(o.taskId, {
        type: 'context.compacted',
        summary: `Context compacted: ${n} message${n === 1 ? '' : 's'} summarized${o.auto ? ' (automatic)' : ''}`,
        payload: { summary, covered, summarized: n, auto: o.auto, kind: provider.kind, ...(o.usage ? { used: o.usage.tokens, window: o.usage.window } : {}) },
      });
      return { summary, covered };
    } catch (e) {
      if (o.signal.aborted) return null;
      try {
        recorder.append(o.taskId, { type: 'context.compact-failed', summary: `Compaction failed, so the full conversation was used: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`, payload: { auto: o.auto } });
      } catch {
        /* informational */
      }
      if (!o.auto) throw e;
      return null;
    }
  };

  return {
    async compact({ taskId, providerId, model: requestedModel }) {
      const ws = deps.workspace();
      if (!ws) throw new AppError('NO_WORKSPACE', 'Open the folder of this chat first');
      if (active.size > 0 || starting) throw new AppError('BUSY', 'A task is already running. Cancel it or wait for it to finish.');
      if (!deps.summarize) throw new AppError('VALIDATION', 'Compaction is not available in this build');
      const task = recorder.getTask(taskId);
      if (task.workspaceId !== workspaceKey(ws.root)) throw new AppError('VALIDATION', 'That chat belongs to a different folder');
      const provider = deps.provider(providerId);
      if (!provider.enabled) throw new AppError('PROVIDER_FAILED', 'This provider is disabled');
      if (provider.kind !== 'claude-code' && provider.kind !== 'agent-cli') throw new AppError('VALIDATION', 'Compaction needs Claude Code or Antigravity');
      const events = recorder.events(taskId);
      const fresh = messageCount(events) - (lastCompaction(events)?.covered ?? 0);
      if (fresh < 2) return { compacted: false, messages: 0 };
      const ac = new AbortController();
      let finish = () => {};
      const done = new Promise<void>((r) => (finish = r));
      active.set(taskId, { ac, done });
      try {
        const s = await summarizeChat(provider, events, { cwd: ws.root, model: requestedModel, signal: ac.signal, auto: false, taskId });
        return { compacted: !!s, messages: s ? fresh : 0 };
      } finally {
        active.delete(taskId);
        finish();
      }
    },
    async start({ providerId, prompt, taskId, model: requestedModel, effort: requestedEffort, autonomous, pinnedContext, attachments, autoRoute, activeFile }) {
      const ws = deps.workspace();
      if (!ws) throw new AppError('NO_WORKSPACE', 'Open a folder before running a task');
      // One run at a time: approvals and the CLI's own conversation state are per run, and the machine is small.
      if (active.size > 0 || starting) throw new AppError('BUSY', 'A task is already running. Cancel it or wait for it to finish.');
      starting = true;
      let savedDir: string | undefined;
      try {
        let provider = deps.provider(providerId);
        let modelOverride = requestedModel;
        let effort = requestedEffort;
        // Auto-route (opt-in per chat): frontend-only turns go to the chat's Antigravity provider. Decided here, in main,
        // from the prompt and Orbyte's own records; the renderer only supplies the opt-in and which provider to use.
        let route: RouteDecision | null = null;
        if (autoRoute) {
          let recent: string[] = [];
          if (taskId) {
            try {
              recent = recentChangedFiles(recorder.events(taskId));
            } catch {
              recent = [];
            }
          }
          route = routeTurn(prompt, mentionedPaths(prompt), recent, autoRoute.patterns ?? DEFAULT_FRONTEND_PATTERNS);
          if (route.kind === 'agent-cli' && provider.kind !== 'agent-cli') {
            const front = deps.provider(autoRoute.frontendProviderId);
            if (front.kind !== 'agent-cli') throw new AppError('VALIDATION', 'The auto-route provider is not an Antigravity provider');
            provider = front;
            modelOverride = autoRoute.model;
            effort = autoRoute.effort;
          }
        }
        if (!provider.enabled) throw new AppError('PROVIDER_FAILED', 'This provider is disabled');
        const runKind = provider.kind;
        const runEffort = effort ?? null;
        const onRunHere = (r: RunReport) => onRun({ ...r, kind: runKind, effort: runEffort });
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
        // A follow-up's earlier turns: compaction (context too full) and a fork's native Claude Code session are decided here.
        let earlier: ReturnType<Recorder['events']> = [];
        if (taskId) {
          try {
            earlier = recorder.events(taskId);
          } catch {
            earlier = [];
          }
        }
        const compactNeed = taskId && deps.summarize && deps.compaction && (provider.kind === 'claude-code' || provider.kind === 'agent-cli') ? shouldAutoCompact(earlier, provider.kind, modelOverride, deps.compaction()) : null;
        const nativeFork = taskId && !compactNeed && provider.kind === 'claude-code' && lastRunKind(earlier) === 'claude-code' ? pendingNativeFork(earlier) : null;
        const convo = taskId ? conversationOf(earlier, provider.kind) : [];
        const model = await deps.clientFor(provider, { cwd: ws.root, onRun: onRunHere, onStep, model: modelOverride, effort, ...(addDirs.length ? { addDirs } : {}), ...(nativeFork ? { resume: { sessionId: nativeFork, fallback: convo } } : {}) });

        let task: TaskRun;
        let seed: string[] | undefined;
        /** Seed lines put before the conversation lines (so a compaction can swap the conversation part in place). */
        let pre = 0;
        /** Set when this follow-up runs on a different provider kind than the chat's last run. */
        let switchHandoff: string | null = null;
        if (taskId) {
          // Follow-up in an existing chat: the earlier turns become context, the new prompt is recorded on the same task.
          task = recorder.getTask(taskId);
          if (undoing.has(taskId)) throw new AppError('BUSY', 'This chat is being undone. Wait for it to finish.');
          if (task.workspaceId !== workspaceKey(ws.root)) throw new AppError('VALIDATION', 'That chat belongs to a different folder');
          // A fork resuming the parent's Claude Code session already has the conversation; it is not sent twice.
          seed = nativeFork ? [] : [...convo];
          const fromKind = lastRunKind(earlier);
          recorder.append(taskId, { type: 'user.message', summary: 'Follow-up', payload: { prompt } });
          if (nativeFork) recorder.append(taskId, { type: 'fork.resumed', summary: 'Fork continues the parent Claude Code session (--fork-session)', payload: { kind: provider.kind } });
          if (fromKind && fromKind !== provider.kind) {
            // 'auto' when the per-turn route chose this provider; otherwise the user picked it.
            const why = route && route.kind === provider.kind ? 'auto' : 'manual';
            recorder.append(taskId, {
              type: 'provider.switched',
              summary: `Switched from ${fromKind === 'claude-code' ? 'Claude Code' : 'Antigravity'} to ${provider.kind === 'claude-code' ? 'Claude Code' : 'Antigravity'}${why === 'auto' ? ' (auto)' : ''}`,
              payload: { fromKind, toKind: provider.kind, model: modelOverride ?? null, effort: effort ?? null, reason: why },
            });
            const src = { taskId, title: task.title ?? 'Chat', status: task.status, events: earlier, fromKind, toKind: provider.kind };
            // The file copy (for CLIs started outside Orbyte) keeps the recent turns; the injected copy leaves them out,
            // because this run already gets the whole conversation in its seed.
            void deps.writeHandoff?.(ws, buildSwitchHandoff(src)).catch(() => undefined);
            switchHandoff = buildSwitchHandoff({ ...src, turns: false });
          }
        } else {
          task = recorder.createTask({ workspaceId: workspaceKey(ws.root), prompt, ...(autonomous ? { mode: 'autonomous' as const } : {}) });
        }
        if (route) {
          recorder.append(task.id, { type: 'route.decided', summary: `Auto route: ${provider.kind === 'agent-cli' ? 'Antigravity' : 'Claude Code'} (${route.reason})`, payload: { kind: provider.kind, routed: route.kind, reason: route.reason, matched: route.matched, model: modelOverride ?? null, effort: effort ?? null } });
        }
        if (saved.length) {
          recorder.append(task.id, { type: 'attachments.added', summary: `Attached ${saved.length} image${saved.length === 1 ? '' : 's'}`, payload: { files: saved.map((f) => ({ name: f.name, path: f.path, ...(f.source ? { source: f.source } : {}), ...(f.at !== undefined ? { at: f.at } : {}) })) } });
          const lines = attachmentLines(saved);
          seed = [...lines, ...(seed ?? [])];
          pre += lines.length;
        }
        if (earlierFiles.length) seed = [...(seed ?? []), ...attachmentLines(earlierFiles, { earlier: true })];
        // Include open file: main re-reads it through the workspace policy and quotes it as untrusted text (never blocks a run).
        if (activeFile) {
          const af = await activeFileContext(ws, activeFile);
          if (af) {
            seed = [...(seed ?? []), af.text];
            recorder.append(task.id, { type: 'context.open-file', summary: `Open file sent: ${af.path}#L${af.startLine}-${af.endLine}${af.truncated ? ' (cut to fit)' : ''}`, payload: { path: af.path, startLine: af.startLine, endLine: af.endLine, truncated: af.truncated } });
          }
        }
        try {
          const sc = await deps.skillContext?.(prompt);
          if (sc?.names.length) {
            seed = [...sc.lines, ...(seed ?? [])];
            pre += sc.lines.length;
            recorder.append(task.id, { type: 'skills.used', summary: `Used skills: ${sc.names.join(', ')}`, payload: { names: sc.names } });
          }
        } catch {
          /* skills are optional context; a failure must not stop the run */
        }
        // Project memory (OUC-1): approved context for CLI providers. Never stops a run, except when the user's constraints cannot fit.
        let handoffInjected = false;
        if (pinnedContext) {
          if (pinnedContext.text) {
            seed = [pinnedContext.text, ...(seed ?? [])];
            pre++;
          }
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
              // In-chat switch (decided above from the last provider.run kind): the switch handoff is injected.
              if (switchHandoff) handoff = { text: switchHandoff, from: task.title ?? 'This chat' };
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
            if (inj.text) {
              seed = [inj.text, ...(seed ?? [])];
              pre++;
            }
            if (inj.handoffFrom) handoffInjected = true;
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
        // Project memory off (or the handoff did not fit): the switch handoff still reaches the new provider.
        if (switchHandoff && !handoffInjected) {
          seed = [switchHandoff, ...(seed ?? [])];
          pre++;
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
                // Auto-compaction: the context of the last run crossed the threshold, so the earlier conversation is
                // summarized first (same provider, no tools) and the summary replaces it in this run's seed.
                if (compactNeed && deps.summarize && seed) {
                  // The chat is working from here on (the UI shows it running and the Agents count includes it).
                  try {
                    recorder.setStatus(task.id, 'running', { type: 'task.status', summary: 'Compacting the conversation before this turn' });
                  } catch {
                    /* informational */
                  }
                  const s = await summarizeChat(provider, earlier, { cwd: ws.root, model: modelOverride, signal: ac.signal, auto: true, usage: compactNeed, taskId: task.id });
                  if (s) {
                    const next = conversationOf([...earlier, { type: 'context.compacted', summary: '', redactedPayloadJson: JSON.stringify({ summary: s.summary, covered: s.covered }) }], provider.kind);
                    seed.splice(pre, convo.length, ...next);
                  }
                }
                await runtime.run(task.id, prompt, ac.signal, seed);
              } finally {
                release();
                // Files the CLI changed itself (not through an Orbyte patch) are recorded so a later provider knows.
                try {
                  const applied = new Set<string>();
                  for (const e of recorder.events(task.id).slice(evCount)) {
                    const m = e.type === 'patch.applied' ? /^Applied (.+)$/.exec(e.summary ?? '') : null;
                    if (m) applied.add(m[1]!.split('\\').join('/'));
                  }
                  if (applied.size) deps.onPatchesApplied?.({ root: ws.root, paths: [...applied] });
                  if (before) {
                    const afterSnap = await snapshotTree(ws.root);
                    const partial = !!(before.truncated || afterSnap.truncated);
                    const direct = changedPaths(before, afterSnap).filter((p) => !applied.has(p) && !isOrbyteOwn(p));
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

export function taskRunHandlers(runner: TaskRunner): Pick<Handlers, 'tasks:run' | 'tasks:cancel' | 'tasks:undo' | 'tasks:compact'> {
  return {
    'tasks:run': (req) => runner.start(req),
    'tasks:compact': (req) => runner.compact(req),
    'tasks:cancel': ({ taskId }) => runner.cancel(taskId),
    'tasks:undo': ({ taskId }) => runner.undo(taskId),
  };
}
