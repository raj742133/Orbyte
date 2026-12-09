// Phase 9: runs a checked mission plan. One worktree per node, explicit timeout, retries and cancellation,
// ownership enforcement after each attempt, skip of dependents when a node fails. Nothing is merged here:
// finished worktrees are kept for merge review, and dependents start from the base revision (not their dependencies' output).
import type { MissionPlan, NodeState } from '../../shared/schemas/mission';
import { checkPlan, readyNodes, skippedAfter } from './dag';
import { ownershipViolations, type WorkerTree, type WorktreeManager } from './worktree';

export interface WorkerContext {
  nodeId: string;
  prompt: string;
  tree: WorkerTree;
  signal: AbortSignal;
}
export type WorkerOutcome = { ok: true; message?: string } | { ok: false; error: string };

export interface NodeResult {
  state: NodeState;
  attempts: number;
  error?: string;
  changed: string[];
  tree?: WorkerTree;
  /** Set once the user merged this node's branch into the primary checkout (uncommitted there). */
  merged?: boolean;
}
export interface MissionResult {
  missionId: string;
  nodes: Record<string, NodeResult>;
}

export interface MissionRunnerDeps {
  worktrees: WorktreeManager;
  runWorker: (ctx: WorkerContext) => Promise<WorkerOutcome>;
  /** Called after every state change so a crash leaves a record. Failures here never affect the run. */
  save?: (r: MissionResult) => void;
  /** Pilot gate: stays 1 until two-worker recovery is accepted. The plan's own concurrency is capped by this. */
  maxConcurrency?: number;
}

export function createMissionRunner(deps: MissionRunnerDeps) {
  const cap = Math.max(1, deps.maxConcurrency ?? 1);
  const live = new Map<string, AbortController>();
  let createChain: Promise<void> = Promise.resolve();

  async function attempt(missionId: string, node: MissionPlan['nodes'][number], res: NodeResult, signal: AbortSignal): Promise<void> {
    let tree: WorkerTree | undefined;
    for (let n = 0; n <= node.maxRetries; n++) {
      if (signal.aborted) {
        res.state = 'cancelled';
        return;
      }
      res.attempts = n + 1;
      try {
        // Serialized: two `git worktree add` calls at once can race on the repository's ref and config locks.
        const made = createChain.then(() => deps.worktrees.create(missionId, node.id));
        createChain = made.then(() => undefined, () => undefined);
        tree = await made;
        const ac = new AbortController();
        const onAbort = () => ac.abort();
        signal.addEventListener('abort', onAbort, { once: true });
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          ac.abort();
        }, node.timeoutMs);
        let outcome: WorkerOutcome;
        try {
          outcome = await deps.runWorker({ nodeId: node.id, prompt: node.prompt, tree, signal: ac.signal });
        } catch (e) {
          outcome = { ok: false, error: e instanceof Error ? e.message : 'worker crashed' };
        } finally {
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
        }
        if (signal.aborted) {
          res.state = 'cancelled';
          res.error = 'Cancelled';
        } else if (timedOut) {
          res.state = 'failed';
          res.error = `Timed out after ${node.timeoutMs} ms`;
        } else if (!outcome.ok) {
          res.state = 'failed';
          res.error = outcome.error;
        } else {
          const changed = await deps.worktrees.changedFiles(tree);
          const bad = ownershipViolations(changed, node.ownedPaths);
          res.changed = changed;
          if (bad.length) {
            res.state = 'failed';
            res.error = `Changed files outside its owned paths: ${bad.slice(0, 5).join(', ')}`;
          } else {
            res.state = 'done';
            res.error = undefined;
            res.tree = tree;
            return; // keep the worktree for merge review
          }
        }
      } catch (e) {
        res.state = 'failed';
        res.error = e instanceof Error ? e.message : 'worktree error';
      }
      // A failed or cancelled attempt leaves nothing behind; a retry starts from a clean copy.
      if (tree) await deps.worktrees.remove(tree).catch(() => undefined);
      tree = undefined;
      if (res.state === 'cancelled') return;
    }
  }

  return {
    /** Cancels a running mission; running workers get an abort signal. */
    cancel(missionId: string): boolean {
      const ac = live.get(missionId);
      ac?.abort();
      return !!ac;
    },

    async run(missionId: string, input: unknown): Promise<MissionResult> {
      const checked = checkPlan(input);
      if (!checked.ok) throw new Error(`Invalid mission plan: ${checked.errors.join(' ')}`);
      if (live.has(missionId)) throw new Error('This mission is already running.');
      const { plan } = checked;
      const ac = new AbortController();
      live.set(missionId, ac);
      const state = new Map<string, NodeState>(plan.nodes.map((n) => [n.id, 'pending']));
      const result: MissionResult = { missionId, nodes: Object.fromEntries(plan.nodes.map((n) => [n.id, { state: 'pending', attempts: 0, changed: [] }])) };
      const sync = () => {
        for (const [id, s] of state) result.nodes[id]!.state = s;
        try {
          deps.save?.(structuredClone(result));
        } catch {
          /* best effort */
        }
      };
      const slots = Math.min(plan.concurrency, cap);
      const running = new Set<Promise<void>>();
      try {
        while (true) {
          if (ac.signal.aborted) {
            for (const [id, s] of state) if (s === 'pending') state.set(id, 'cancelled');
          } else {
            for (const id of skippedAfter(plan, state)) state.set(id, 'skipped');
            for (const id of readyNodes(plan, state, slots - running.size)) {
              state.set(id, 'running');
              const node = plan.nodes.find((n) => n.id === id)!;
              const res = result.nodes[id]!;
              const p: Promise<void> = attempt(missionId, node, res, ac.signal)
                .catch((e: unknown) => {
                  res.state = 'failed';
                  res.error = e instanceof Error ? e.message : 'failed';
                })
                .then(() => {
                  state.set(id, res.state === 'running' || res.state === 'pending' ? 'failed' : res.state);
                  running.delete(p);
                  sync();
                });
              running.add(p);
            }
          }
          sync();
          if (running.size === 0) break;
          await Promise.race(running);
        }
      } finally {
        live.delete(missionId);
      }
      return result;
    },

    /** After a crash: record that unfinished nodes were interrupted and list the worktrees still on disk. */
    async recover(previous: MissionResult): Promise<{ result: MissionResult; leftovers: WorkerTree[] }> {
      const result = structuredClone(previous);
      for (const r of Object.values(result.nodes)) {
        if (r.state === 'running') {
          r.state = 'failed';
          r.error = 'Interrupted by an app restart';
        } else if (r.state === 'pending') r.state = 'cancelled';
      }
      const leftovers = (await deps.worktrees.leftovers()).filter((t) => t.missionId === previous.missionId);
      return { result, leftovers };
    },

    /** Removes every worktree and branch of a mission. The caller asks the user first (CLAUDE.md rule 14). */
    async cleanup(missionId: string): Promise<number> {
      const trees = (await deps.worktrees.leftovers()).filter((t) => t.missionId === missionId);
      for (const t of trees) await deps.worktrees.remove(t);
      return trees.length;
    },
  };
}
export type MissionRunner = ReturnType<typeof createMissionRunner>;
