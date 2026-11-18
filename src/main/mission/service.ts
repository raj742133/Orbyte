// Phase 9: connects the mission runner to the real task runner. One worker at a time (maxConcurrency 1).
// Each worker is a TaskRunner whose workspace is the node's git worktree, so its files and its recorded task
// belong to the worktree, never to the primary checkout. The worktree is isolation for review, not a sandbox.
import { randomBytes } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AppError } from '../errors';
import type { TaskRunner } from '../agent/tasks';
import type { Workspace } from '../workspace';
import type { MissionStatus } from '../../shared/schemas/mission';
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
  confirm: (info: { root: string; title: string; nodes: number; dirty: string[] }) => Promise<boolean>;
  worktrees?: (repoRoot: string, baseDir: string) => WorktreeManager;
}

export function createMissionService(deps: MissionServiceDeps) {
  const results = new Map<string, MissionResult>();
  const live = new Map<string, Promise<void>>();
  let current: ReturnType<typeof createMissionRunner> | null = null;
  const view = (id: string, r: MissionResult): MissionStatus => ({
    missionId: id,
    running: live.has(id),
    nodes: Object.fromEntries(
      Object.entries(r.nodes).map(([k, n]) => [
        k,
        { state: n.state, attempts: n.attempts, ...(n.error ? { error: n.error } : {}), changed: n.changed, ...(n.tree ? { branch: n.tree.branch } : {}) },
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

  return {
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
      const runner = createMissionRunner({
        worktrees: wt,
        maxConcurrency: 1, // pilot gate: raised only after two-worker recovery is accepted
        save: (r) => {
          results.set(missionId, r);
          void persist(r);
        },
        runWorker: async ({ prompt, tree, signal }) => {
          const tr = deps.runnerFor(await deps.openWorktree(tree.path));
          let taskId: string | undefined;
          const onAbort = () => {
            if (taskId) tr.cancel(taskId);
          };
          signal.addEventListener('abort', onAbort, { once: true });
          try {
            taskId = (await tr.start({ providerId, prompt })).id;
            if (signal.aborted) onAbort();
            await tr.settled(taskId);
            const s = deps.taskStatus(taskId);
            return s === 'completed' ? { ok: true } : { ok: false, error: `Agent run ${s}` };
          } finally {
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
