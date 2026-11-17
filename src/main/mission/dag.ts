// Phase 9: pure DAG checks for a mission plan. Rejects anything ambiguous instead of guessing:
// unknown or self dependencies, cycles, duplicate ids, and unordered nodes whose owned paths overlap.
import { MissionPlan, type NodeState } from '../../shared/schemas/mission';

export type PlanCheck = { ok: true; plan: MissionPlan; order: string[]; layers: string[][] } | { ok: false; errors: string[] };

const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();
/** Same file, or one is a folder containing the other. */
export const pathsOverlap = (a: string, b: string): boolean => {
  const x = norm(a);
  const y = norm(b);
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
};

export function checkPlan(input: unknown): PlanCheck {
  const parsed = MissionPlan.safeParse(input);
  if (!parsed.success) return { ok: false, errors: parsed.error.issues.map((i) => `${i.path.join('.') || 'plan'}: ${i.message}`) };
  const plan = parsed.data;
  const errors: string[] = [];
  const ids = new Set<string>();
  for (const n of plan.nodes) {
    if (ids.has(n.id)) errors.push(`Duplicate node id "${n.id}".`);
    ids.add(n.id);
  }
  for (const n of plan.nodes) {
    for (const d of n.dependsOn) {
      if (d === n.id) errors.push(`Node "${n.id}" depends on itself.`);
      else if (!ids.has(d)) errors.push(`Node "${n.id}" depends on unknown node "${d}".`);
    }
    if (new Set(n.dependsOn).size !== n.dependsOn.length) errors.push(`Node "${n.id}" lists a dependency twice.`);
  }
  if (errors.length) return { ok: false, errors };

  // Kahn's algorithm, level by level; whatever is left is on a cycle.
  const indeg = new Map(plan.nodes.map((n) => [n.id, n.dependsOn.length]));
  const layers: string[][] = [];
  let frontier = plan.nodes.filter((n) => n.dependsOn.length === 0).map((n) => n.id);
  let seen = 0;
  while (frontier.length) {
    layers.push(frontier);
    seen += frontier.length;
    const next: string[] = [];
    for (const id of frontier) {
      for (const n of plan.nodes) {
        if (!n.dependsOn.includes(id)) continue;
        const left = indeg.get(n.id)! - 1;
        indeg.set(n.id, left);
        if (left === 0) next.push(n.id);
      }
    }
    frontier = next;
  }
  if (seen !== plan.nodes.length) {
    const done = new Set(layers.flat());
    const stuck = plan.nodes.filter((n) => !done.has(n.id)).map((n) => n.id);
    return { ok: false, errors: [`The plan has a dependency cycle involving: ${stuck.join(', ')}.`] };
  }

  // Ancestors per node, to know which pairs can ever run at the same time.
  const byId = new Map(plan.nodes.map((n) => [n.id, n]));
  const anc = new Map<string, Set<string>>();
  for (const id of layers.flat()) {
    const s = new Set<string>();
    for (const d of byId.get(id)!.dependsOn) {
      s.add(d);
      for (const a of anc.get(d)!) s.add(a);
    }
    anc.set(id, s);
  }
  for (let i = 0; i < plan.nodes.length; i++) {
    for (let j = i + 1; j < plan.nodes.length; j++) {
      const a = plan.nodes[i]!;
      const b = plan.nodes[j]!;
      if (anc.get(a.id)!.has(b.id) || anc.get(b.id)!.has(a.id)) continue; // ordered: never concurrent
      const hit = a.ownedPaths.flatMap((p) => b.ownedPaths.filter((q) => pathsOverlap(p, q)).map((q) => `${p} / ${q}`));
      if (hit.length) errors.push(`Nodes "${a.id}" and "${b.id}" could run together but both own ${hit[0]}. Order them with a dependency or split the paths.`);
    }
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, plan, order: layers.flat(), layers };
}

/** Nodes that may start now: pending, every dependency done, within the free concurrency slots. */
export function readyNodes(plan: MissionPlan, state: ReadonlyMap<string, NodeState>, slots: number): string[] {
  const out: string[] = [];
  for (const n of plan.nodes) {
    if (out.length >= slots) break;
    if ((state.get(n.id) ?? 'pending') === 'pending' && n.dependsOn.every((d) => state.get(d) === 'done')) out.push(n.id);
  }
  return out;
}

/** After a failure or cancel, pending nodes that can never run (a dependency did not finish) become skipped. */
export function skippedAfter(plan: MissionPlan, state: ReadonlyMap<string, NodeState>): string[] {
  const dead = new Set(plan.nodes.filter((n) => ['failed', 'cancelled', 'skipped'].includes(state.get(n.id) ?? '')).map((n) => n.id));
  const out: string[] = [];
  let grew = true;
  while (grew) {
    grew = false;
    for (const n of plan.nodes) {
      if (dead.has(n.id) || (state.get(n.id) ?? 'pending') !== 'pending') continue;
      if (n.dependsOn.some((d) => dead.has(d))) {
        dead.add(n.id);
        out.push(n.id);
        grew = true;
      }
    }
  }
  return out;
}
