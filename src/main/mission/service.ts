// Phase 9: connects the mission runner to the real task runner. One worker at a time (maxConcurrency 1).
// Each worker is a TaskRunner whose workspace is the node's git worktree, so its files and its recorded task
// belong to the worktree, never to the primary checkout. The worktree is isolation for review, not a sandbox.
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AppError } from '../errors';
import type { TaskRunner, PinnedContext } from '../agent/tasks';
import type { Workspace } from '../workspace';
import { z } from 'zod';
import { MissionId, type MissionStatus, type NodeRoute } from '../../shared/schemas/mission';
import { routeNode, routePlan } from './route';
import type { RouteKind } from '../agent/route';
import { checkPlan } from './dag';
import { createMissionRunner, type MissionResult } from './runner';
import { createWorktreeManager, type WorktreeManager } from './worktree';

export interface MissionServiceDeps {
  workspace: () => Workspace | null;
  /** Folder for worktrees; must be outside the project. */
  baseDir: string;
  /** Folder for mission state files (best effort, for crash recovery). */
  stateDir?: string;
  /** A TaskRunner whose workspace is fixed to this worktree. Shares the app's limiter, broker and recorder. */
  runnerFor: (ws: Workspace) => TaskRunner;
  openWorktree: (path: string) => Promise<Workspace>;
  taskStatus: (taskId: string) => string;
  /** Native main-process yes/no. Declined means nothing starts. */
  confirm: (info: { root: string; title: string; nodes: number; dirty: string[]; workers?: number }) => Promise<boolean>;
  /** Native main-process yes/no for merging a node into the checkout or deleting a mission's worktrees. */
  confirmAction: (info: { title: string; detail: string }) => Promise<boolean>;
  /** Fixed worker cap (tests, E2E pilot). Omitted: missionWorkers(plan) decides (2 for routed plans whose steps all declare ownedPaths, else 1). */
  maxConcurrency?: number;
  /** OUC-5: approved project memory for the primary checkout, read once per mission. Null/empty = none. */
  pinContext?: (ws: Workspace, providerId: string) => Promise<PinnedContext | null>;
  worktrees?: (repoRoot: string, baseDir: string) => WorktreeManager;
  /** Kind of a stored provider ('claude-code' | 'agent-cli' | …), or null when unknown. Used to check the routing targets. */
  providerKind?: (providerId: string) => string | null;
  /** Records the user's "Retry on Claude Code" on the retry's task (route.fallback). Best effort. */
  recordFallback?: (taskId: string, info: { nodeId: string; missionId: string; fromKind: string; error: string }) => void;
}

/** The decision a step waits for after an Antigravity failure. null = give up (the step fails with the original error). */
type FallbackDecision = { kind: 'claude-code'; model?: string; effort?: string } | null;

// A state file is data on disk: validate before trusting it (it can be stale, truncated or edited).
const Id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
const PersistedMission = z.object({
  missionId: MissionId,
  nodes: z.record(
    Id,
    z.object({
      state: z.enum(['pending', 'running', 'done', 'failed', 'cancelled', 'skipped']),
      attempts: z.number().int().min(0),
      error: z.string().optional(),
      changed: z.array(z.string()),
      merged: z.boolean().optional(),
      tree: z.object({ missionId: Id, nodeId: Id, path: z.string(), branch: z.string(), baseSha: z.string() }).strict().optional(),
    }),
  ),
});

export function createMissionService(deps: MissionServiceDeps) {
  const results = new Map<string, MissionResult>();
  const live = new Map<string, Promise<void>>();
  let current: ReturnType<typeof createMissionRunner> | null = null;
  /** Running step -> its agent task id, so the panel can say which step an approval belongs to. Never persisted. */
  const liveTasks = new Map<string, string>();
  const pinned = new Map<string, { ctx: PinnedContext; at: number }>();
  /** missionId -> nodeId -> where the step runs (kept in memory for the panel; not persisted across restarts). */
  const routes = new Map<string, Record<string, NodeRoute>>();
  /** `${missionId}/${nodeId}` -> resolver of a step paused after an Antigravity failure. */
  const fallbacks = new Map<string, (d: FallbackDecision) => void>();
  /** missionId -> which provider runs a kind of agent in that mission (null = none named). */
  const targets = new Map<string, (kind: RouteKind) => string | null>();
  const kindOf = (id: string) => deps.providerKind?.(id) ?? null;
  const view = (id: string, r: MissionResult): MissionStatus => ({
    missionId: id,
    running: live.has(id),
    ...(pinned.has(id) ? { memory: { parts: pinned.get(id)!.ctx.parts.map((p) => p.name), pinnedAt: pinned.get(id)!.at } } : {}),
    nodes: Object.fromEntries(
      Object.entries(r.nodes).map(([k, n]) => [
        k,
        { state: n.state, attempts: n.attempts, ...(n.error ? { error: n.error } : {}), changed: n.changed, ...(n.tree ? { branch: n.tree.branch } : {}), ...(n.merged ? { merged: true } : {}), ...(liveTasks.has(`${id}/${k}`) ? { taskId: liveTasks.get(`${id}/${k}`) } : {}), ...(routes.get(id)?.[k] ? { route: routes.get(id)![k]! } : {}) },
      ]),
    ),
  });
  const persist = async (r: MissionResult) => {
    if (!deps.stateDir) return;
    try {
      await mkdir(deps.stateDir, { recursive: true });
      const f = join(deps.stateDir, `${r.missionId}.json`);
      await writeFile(`${f}.tmp`, JSON.stringify(r));
      await rename(`${f}.tmp`, f);
    } catch {
      /* best effort */
    }
  };

  const manager = () => {
    const ws = deps.workspace();
    if (!ws) throw new AppError('NO_WORKSPACE', 'Open a folder first');
    return (deps.worktrees ?? ((r, b) => createWorktreeManager({ repoRoot: r, baseDir: b })))(ws.root, deps.baseDir);
  };
  const node = (missionId: string, nodeId: string) => {
    const r = results.get(missionId);
    const n = r?.nodes[nodeId];
    if (!r || !n) throw new AppError('NOT_FOUND', 'Unknown mission or step');
    return { r, n };
  };
  let recovered: string | null = null;
  /** After a restart: load saved missions, mark interrupted steps, and keep finished worktrees for review. */
  const recover = async () => {
    const ws = deps.workspace();
    if (!ws || !deps.stateDir || recovered === ws.root) return;
    recovered = ws.root;
    const wt = manager();
    const rr = createMissionRunner({ worktrees: wt, runWorker: async () => ({ ok: false, error: 'not running' }) });
    let files: string[] = [];
    try {
      files = (await readdir(deps.stateDir)).filter((f) => f.endsWith('.json'));
    } catch {
      return;
    }
    for (const f of files) {
      try {
        const parsed = PersistedMission.safeParse(JSON.parse(await readFile(join(deps.stateDir, f), 'utf8')));
        if (!parsed.success || results.has(parsed.data.missionId) || `${parsed.data.missionId}.json` !== f) continue;
        const { result, leftovers } = await rr.recover(parsed.data as MissionResult);
        const onDisk = new Set(leftovers.map((t) => t.nodeId));
        // A finished step whose worktree is gone can no longer be reviewed or merged.
        for (const [id, n] of Object.entries(result.nodes)) if (n.tree && !onDisk.has(id)) delete n.tree;
        results.set(result.missionId, result);
        await persist(result);
      } catch {
        /* a bad file never blocks the others */
      }
    }
  };

  return {
    recover,
    async list(): Promise<MissionStatus[]> {
      await recover();
      return [...results.entries()].map(([id, r]) => view(id, r)).sort((a, b) => b.missionId.localeCompare(a.missionId));
    },

    async review(missionId: string, nodeId: string) {
      const { n } = node(missionId, nodeId);
      if (n.state !== 'done' || !n.tree) throw new AppError('VALIDATION', 'This step has no changes to review.');
      const d = await manager().diff(n.tree);
      return { ...d, changed: n.changed };
    },

    /** Merges one finished step into the checkout WITHOUT committing. Needs a native yes; never overwrites local edits. */
    async apply(missionId: string, nodeId: string): Promise<{ merged: true } | { merged: false; reason: 'dirty' | 'conflict' | 'declined' | 'empty'; files: string[] }> {
      const { r, n } = node(missionId, nodeId);
      if (live.has(missionId)) throw new AppError('BUSY', 'Wait for the mission to finish.');
      if (n.state !== 'done' || !n.tree) throw new AppError('VALIDATION', 'This step has no changes to merge.');
      if (n.merged) throw new AppError('VALIDATION', 'This step was already merged.');
      const ok = await deps.confirmAction({
        title: 'Merge step into your project?',
        detail: `Step "${nodeId}" changed ${n.changed.length} file(s). They are merged into your working tree and left uncommitted so you can review and commit them. If they touch files you have edited, or conflict, nothing is changed.`,
      });
      if (!ok) return { merged: false, reason: 'declined', files: [] };
      const wt = manager();
      await wt.commitAll(n.tree, `Orbyte mission ${missionId}: ${nodeId}`);
      const res = await wt.mergeIntoPrimary(n.tree, n.changed);
      if (res.merged) {
        n.merged = true;
        await persist(r);
        return { merged: true };
      }
      return res;
    },

    /** Deletes a mission's worktrees and branches after a native yes. Merged changes in the checkout are untouched. */
    async discard(missionId: string): Promise<{ removed: number }> {
      const { r } = node(missionId, Object.keys(results.get(missionId)?.nodes ?? {})[0] ?? '');
      if (live.has(missionId)) throw new AppError('BUSY', 'Cancel the mission first.');
      const ok = await deps.confirmAction({
        title: 'Delete mission worktrees?',
        detail: 'Removes each worker folders and branches. Changes not yet merged into your project are lost. Merged changes stay.',
      });
      if (!ok) return { removed: 0 };
      const removed = await createMissionRunner({ worktrees: manager(), runWorker: async () => ({ ok: false, error: 'n/a' }) }).cleanup(missionId);
      for (const n of Object.values(r.nodes)) delete n.tree;
      await persist(r);
      return { removed };
    },

    check: (plan: unknown) => {
      const c = checkPlan(plan);
      return c.ok ? { ok: true as const, order: c.order, layers: c.layers } : { ok: false as const, errors: c.errors };
    },

    async start(providerId: string, plan: unknown): Promise<{ missionId: string }> {
      const ws = deps.workspace();
      if (!ws) throw new AppError('NO_WORKSPACE', 'Open a folder before starting a mission');
      if (live.size > 0) throw new AppError('BUSY', 'A mission is already running. Cancel it or wait for it to finish.');
      const c = checkPlan(plan);
      if (!c.ok) throw new AppError('VALIDATION', `Invalid mission plan: ${c.errors.join(' ')}`);
      const wt = (deps.worktrees ?? ((r, b) => createWorktreeManager({ repoRoot: r, baseDir: b })))(ws.root, deps.baseDir);
      const pf = await wt.preflight();
      if (!pf.isRepo) throw new AppError('VALIDATION', 'Missions need a git repository.');
      if (!pf.hasCommit) throw new AppError('VALIDATION', 'Missions need at least one commit.');
      const workers = deps.maxConcurrency ?? missionWorkers(c.plan);
      if (!(await deps.confirm({ root: ws.root, title: c.plan.title, nodes: c.plan.nodes.length, dirty: pf.primaryDirty, workers }))) {
        throw new AppError('VALIDATION', 'Mission not started: you did not confirm.');
      }
      // Routing: each step's agent is decided now (and shown); the providers it names must be connected and of the right kind.
      const startKind = kindOf(providerId);
      const missionKind: RouteKind = startKind === 'agent-cli' ? 'agent-cli' : 'claude-code';
      const routing = c.plan.routing;
      const planned = routePlan(c.plan.nodes, routing, missionKind);
      const providerFor = (kind: RouteKind): string | null => {
        if (!routing || routing.mode === 'off') return kind === missionKind ? providerId : null;
        if (kind === 'agent-cli') return routing.frontend?.providerId ?? null;
        return routing.default?.providerId ?? (missionKind === 'claude-code' ? providerId : null);
      };
      for (const [id, r] of Object.entries(planned)) {
        const pid = providerFor(r.kind);
        if (!pid) throw new AppError('VALIDATION', `Step ${id} is routed to ${r.kind === 'agent-cli' ? 'Antigravity' : 'Claude Code'}, but the plan names no provider for it.`);
        const k = kindOf(pid);
        if (deps.providerKind && k !== r.kind) throw new AppError('VALIDATION', `Step ${id} is routed to ${r.kind === 'agent-cli' ? 'Antigravity' : 'Claude Code'}, but that provider is ${k ?? 'not connected'}.`);
      }
      const missionId = `m${randomBytes(4).toString('hex')}`;
      routes.set(missionId, planned);
      targets.set(missionId, providerFor);
      if (c.plan.context && deps.pinContext) {
        const ctx = await deps.pinContext(ws, providerId);
        if (ctx) pinned.set(missionId, { ctx: { ...ctx, missionId }, at: Date.now() });
      }
      const runner = createMissionRunner({
        worktrees: wt,
        maxConcurrency: workers,
        save: (r) => {
          results.set(missionId, r);
          void persist(r);
        },
        runWorker: async ({ nodeId, prompt, tree, signal }) => {
          const tr = deps.runnerFor(await deps.openWorktree(tree.path));
          let taskId: string | undefined;
          const onAbort = () => {
            if (taskId) tr.cancel(taskId);
          };
          signal.addEventListener('abort', onAbort, { once: true });
          const key = `${missionId}/${nodeId}`;
          const runOn = async (route: NodeRoute): Promise<string> => {
            const pid = providerFor(route.kind);
            if (!pid) throw new AppError('VALIDATION', `No ${route.kind === 'agent-cli' ? 'Antigravity' : 'Claude Code'} provider for step ${nodeId}`);
            const pin = pinned.get(missionId)?.ctx;
            taskId = (await tr.start({ providerId: pid, prompt, ...(route.model ? { model: route.model } : {}), ...(route.effort ? { effort: route.effort } : {}), ...(pin ? { pinnedContext: pin } : {}) })).id;
            liveTasks.set(key, taskId);
            if (signal.aborted) onAbort();
            await tr.settled(taskId);
            return deps.taskStatus(taskId);
          };
          try {
            const route = routes.get(missionId)?.[nodeId] ?? routeNode(c.plan.nodes.find((n) => n.id === nodeId)!, routing, missionKind);
            const s = await runOn(route);
            if (s === 'completed') return { ok: true };
            const error = `Agent run ${s}`;
            // Antigravity failed: ASK FIRST. The step pauses until the user picks "Retry on Claude Code" or gives up.
            if (route.kind !== 'agent-cli' || s === 'cancelled' || signal.aborted || !providerFor('claude-code')) return { ok: false, error };
            route.awaitingFallback = true;
            route.fallback = { from: 'agent-cli', error: error.slice(0, 400), at: Date.now() };
            const decision = await new Promise<FallbackDecision>((resolve) => {
              fallbacks.set(key, resolve);
              const stop = () => resolve(null);
              if (signal.aborted) stop();
              else signal.addEventListener('abort', stop, { once: true });
            });
            fallbacks.delete(key);
            route.awaitingFallback = false;
            if (!decision || signal.aborted) return { ok: false, error: `${error} (Antigravity; not retried)` };
            const retry: NodeRoute = { ...route, kind: 'claude-code', reason: `retry on Claude Code after Antigravity failed (${error})`.slice(0, 300), matched: [], source: 'locked', awaitingFallback: false, ...(decision.model ? { model: decision.model } : { model: undefined }), ...(decision.effort ? { effort: decision.effort as NodeRoute['effort'] } : { effort: undefined }) };
            if (!retry.model) delete retry.model;
            if (!retry.effort) delete retry.effort;
            routes.get(missionId)![nodeId] = retry;
            const s2 = await runOn(retry);
            if (taskId) {
              try {
                deps.recordFallback?.(taskId, { nodeId, missionId, fromKind: 'agent-cli', error });
              } catch {
                /* best effort */
              }
            }
            return s2 === 'completed' ? { ok: true } : { ok: false, error: `Agent run ${s2} (retried on Claude Code)` };
          } finally {
            fallbacks.delete(key);
            liveTasks.delete(key);
            signal.removeEventListener('abort', onAbort);
          }
        },
      });
      current = runner;
      results.set(missionId, { missionId, nodes: Object.fromEntries(c.plan.nodes.map((n) => [n.id, { state: 'pending' as const, attempts: 0, changed: [] }])) });
      const p = runner
        .run(missionId, c.plan)
        .then((r) => {
          results.set(missionId, r);
          void persist(r);
        })
        .catch(() => undefined)
        .then(() => {
          live.delete(missionId);
        });
      live.set(missionId, p);
      return { missionId };
    },

    /** Where each step of a plan would run, and why. Reads nothing but the plan and the provider kinds. */
    route(plan: unknown, providerId?: string): { nodes: Record<string, NodeRoute> } {
      const c = checkPlan(plan);
      if (!c.ok) throw new AppError('VALIDATION', `Invalid mission plan: ${c.errors.join(' ')}`);
      const missionKind: RouteKind = providerId && kindOf(providerId) === 'agent-cli' ? 'agent-cli' : 'claude-code';
      return { nodes: routePlan(c.plan.nodes, c.plan.routing, missionKind) };
    },

    /**
     * Per-step override. A pending step is locked to the agent; a step paused after an Antigravity failure retries on
     * Claude Code (the only retry offered) or, with null, gives up. Anything else is refused.
     */
    setNodeAgent(missionId: string, nodeId: string, agent: { kind: RouteKind; model?: string; effort?: NodeRoute['effort'] } | null): MissionStatus {
      const { r, n } = node(missionId, nodeId);
      const key = `${missionId}/${nodeId}`;
      const waiting = fallbacks.get(key);
      if (waiting) {
        if (agent && agent.kind !== 'claude-code') throw new AppError('VALIDATION', 'After an Antigravity failure the step can only be retried on Claude Code.');
        waiting(agent ? { kind: 'claude-code', ...(agent.model ? { model: agent.model } : {}), ...(agent.effort ? { effort: agent.effort } : {}) } : null);
        fallbacks.delete(key);
        return view(missionId, r);
      }
      if (!live.has(missionId) || n.state !== 'pending') throw new AppError('VALIDATION', 'Only a step that has not started yet (or one waiting after an Antigravity failure) can change agent.');
      if (!agent) throw new AppError('VALIDATION', 'Choose an agent for the step.');
      if (!targets.get(missionId)?.(agent.kind)) throw new AppError('VALIDATION', `This mission has no ${agent.kind === 'agent-cli' ? 'Antigravity' : 'Claude Code'} provider in its routing.`);
      const map = routes.get(missionId) ?? {};
      map[nodeId] = { kind: agent.kind, ...(agent.model ? { model: agent.model } : {}), ...(agent.effort ? { effort: agent.effort } : {}), reason: 'chosen for this step', matched: [], source: 'locked' };
      routes.set(missionId, map);
      return view(missionId, r);
    },

    status(missionId: string): MissionStatus {
      const r = results.get(missionId);
      if (!r) throw new AppError('NOT_FOUND', 'Unknown mission');
      return view(missionId, r);
    },

    cancel(missionId: string): { cancelled: boolean } {
      return { cancelled: Boolean(live.has(missionId) && current?.cancel(missionId)) };
    },

    async shutdown(): Promise<void> {
      for (const id of live.keys()) current?.cancel(id);
      await Promise.all(live.values());
    },
    get active() {
      return live.size;
    },
  };
}
export type MissionService = ReturnType<typeof createMissionService>;

/**
 * Workers that may run at once. Two when the plan routes steps between agents (one Claude Code node and one Antigravity node
 * can then work side by side) and every step declares ownedPaths: checkPlan already rejects two steps that could run together
 * and own overlapping paths, each step runs in its own git worktree, and ownership is checked after each attempt. Otherwise one.
 * A worktree is change isolation, not a sandbox. The plan's own concurrency still caps this.
 */
export function missionWorkers(plan: { routing?: { mode: string } | undefined; nodes: ReadonlyArray<{ ownedPaths: readonly string[] }> }): number {
  const routed = !!plan.routing && plan.routing.mode !== 'off';
  return routed && plan.nodes.length > 1 && plan.nodes.every((n) => n.ownedPaths.length > 0) ? 2 : 1;
}
