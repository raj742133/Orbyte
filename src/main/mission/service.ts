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
import { MissionId, type MissionStatus, type WorktreeInfo } from '../../shared/schemas/mission';
import { checkPlan } from './dag';
import { createMissionRunner, type MissionResult } from './runner';
import { createWorktreeManager, MANUAL_MISSION, type ManagedTree, type WorktreeManager } from './worktree';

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
  confirm: (info: { root: string; title: string; nodes: number; dirty: string[] }) => Promise<boolean>;
  /** Native main-process yes/no for merging a node into the checkout or deleting a mission's worktrees. */
  confirmAction: (info: { title: string; detail: string }) => Promise<boolean>;
  /** Pilot gate: omitted = 1. Only the pilot test raises it; the app never does until recovery is accepted. */
  maxConcurrency?: number;
  /** OUC-5: approved project memory for the primary checkout, read once per mission. Null/empty = none. */
  pinContext?: (ws: Workspace, providerId: string) => Promise<PinnedContext | null>;
  worktrees?: (repoRoot: string, baseDir: string) => WorktreeManager;
}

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
  const view = (id: string, r: MissionResult): MissionStatus => ({
    missionId: id,
    running: live.has(id),
    ...(pinned.has(id) ? { memory: { parts: pinned.get(id)!.ctx.parts.map((p) => p.name), pinnedAt: pinned.get(id)!.at } } : {}),
    nodes: Object.fromEntries(
      Object.entries(r.nodes).map(([k, n]) => [
        k,
        { state: n.state, attempts: n.attempts, ...(n.error ? { error: n.error } : {}), changed: n.changed, ...(n.tree ? { branch: n.tree.branch } : {}), ...(n.merged ? { merged: true } : {}), ...(liveTasks.has(`${id}/${k}`) ? { taskId: liveTasks.get(`${id}/${k}`) } : {}) },
      ]),
    ),
  });
  const info = (m: ManagedTree): WorktreeInfo => ({
    missionId: m.tree.missionId,
    nodeId: m.tree.nodeId,
    branch: m.tree.branch,
    head: m.head.slice(0, 12),
    dirty: m.dirty,
    ahead: m.ahead,
    state: m.tree.missionId === MANUAL_MISSION ? 'manual' : (results.get(m.tree.missionId)?.nodes[m.tree.nodeId]?.state ?? 'orphan'),
    locked: m.locked,
    prunable: m.prunable,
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

    /** Every managed worktree of this project (mission steps, leftovers after a crash, hand-made ones). Read only. */
    async worktrees(): Promise<WorktreeInfo[]> {
      await recover();
      const ws = deps.workspace();
      if (!ws) return [];
      const all = await manager().listAll();
      return all.map((m) => info(m));
    },

    /** A worktree for a hand-started agent run. Not a sandbox: it only keeps that run's edits out of your checkout. */
    async createWorktree(name: string): Promise<WorktreeInfo> {
      const wt = manager();
      const t = await wt.createManual(name);
      const m = (await wt.listAll()).find((x) => x.tree.path === t.path);
      if (!m) throw new AppError('INTERNAL', 'The worktree was created but git does not list it');
      return info(m);
    },

    /**
     * Removes one worktree, and its branch only if asked. Two separate native yeses: the folder (uncommitted work is lost),
     * then the branch (unmerged commits are lost). Declining either leaves that part alone. Never touches the checkout.
     */
    async removeWorktree(missionId: string, nodeId: string, deleteBranch: boolean): Promise<{ removed: boolean; branchDeleted: boolean }> {
      if (live.has(missionId)) throw new AppError('BUSY', 'Cancel the mission first.');
      const wt = manager();
      const hit = (await wt.listAll()).find((x) => x.tree.missionId === missionId && x.tree.nodeId === nodeId);
      if (!hit) throw new AppError('NOT_FOUND', 'No such managed worktree');
      const ok = await deps.confirmAction({
        title: 'Remove this worktree?',
        detail: `Folder for "${missionId}/${nodeId}" is deleted. ${hit.dirty} uncommitted file(s) in it are lost. Your project folder is not touched. The branch ${hit.tree.branch} is kept unless you also agree to delete it next.`,
      });
      if (!ok) return { removed: false, branchDeleted: false };
      let del = false;
      if (deleteBranch) {
        del = await deps.confirmAction({
          title: 'Also delete the branch?',
          detail: `Deletes branch ${hit.tree.branch}. ${hit.ahead} commit(s) on it are not in your current branch and cannot be recovered easily afterwards.`,
        });
      }
      const res = await wt.removeOne({ missionId, nodeId }, { deleteBranch: del });
      const r = results.get(missionId);
      if (r?.nodes[nodeId]) {
        delete r.nodes[nodeId]!.tree;
        await persist(r);
      }
      return res;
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
      if (!(await deps.confirm({ root: ws.root, title: c.plan.title, nodes: c.plan.nodes.length, dirty: pf.primaryDirty }))) {
        throw new AppError('VALIDATION', 'Mission not started: you did not confirm.');
      }
      const missionId = `m${randomBytes(4).toString('hex')}`;
      if (c.plan.context && deps.pinContext) {
        const ctx = await deps.pinContext(ws, providerId);
        if (ctx) pinned.set(missionId, { ctx: { ...ctx, missionId }, at: Date.now() });
      }
      const runner = createMissionRunner({
        worktrees: wt,
        maxConcurrency: deps.maxConcurrency ?? 1, // pilot gate: the app never sets this until two-worker recovery is accepted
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
          try {
            taskId = (await tr.start({ providerId, prompt, ...(pinned.has(missionId) ? { pinnedContext: pinned.get(missionId)!.ctx } : {}) })).id;
            liveTasks.set(`${missionId}/${nodeId}`, taskId);
            if (signal.aborted) onAbort();
            await tr.settled(taskId);
            const s = deps.taskStatus(taskId);
            return s === 'completed' ? { ok: true } : { ok: false, error: `Agent run ${s}` };
          } finally {
            liveTasks.delete(`${missionId}/${nodeId}`);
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
