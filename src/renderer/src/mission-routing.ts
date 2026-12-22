// Missions panel helpers: edit the routing and per-step agent of the plan JSON the user is writing. Pure (text in, text
// out) so they are unit tested; main validates the whole plan again on check/route/start.
import { AGY_BASE_MODEL } from '../../shared/agy-models';
import type { NodeRoute } from '../../shared/schemas/mission';

type Plan = { routing?: unknown; nodes?: Array<Record<string, unknown>> } & Record<string, unknown>;
const parse = (text: string): Plan | null => {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Plan) : null;
  } catch {
    return null;
  }
};
const dump = (p: Plan) => JSON.stringify(p, null, 2);

/** Turns by-area routing on (frontend steps to this Antigravity provider, Hydrogen with `effort`) or off. Null when the text is not a JSON object. */
export function setPlanRouting(text: string, on: { agyProviderId: string; effort: string } | null): string | null {
  const p = parse(text);
  if (!p) return null;
  if (on) p.routing = { mode: 'by-area', frontend: { providerId: on.agyProviderId, model: AGY_BASE_MODEL, effort: on.effort } };
  else delete p.routing;
  return dump(p);
}

/** Locks one step to an agent ('auto' removes the lock so routing decides). Null when the plan or step is not found. */
export function setPlanNodeAgent(text: string, nodeId: string, choice: 'auto' | 'claude-code' | 'agent-cli', effort?: string): string | null {
  const p = parse(text);
  const n = p?.nodes?.find((x) => x && x['id'] === nodeId);
  if (!p || !n) return null;
  if (choice === 'auto') delete n['agent'];
  else n['agent'] = { kind: choice, ...(choice === 'agent-cli' ? { model: AGY_BASE_MODEL } : {}), ...(effort ? { effort } : {}), locked: true };
  return dump(p);
}

/** The routing state the toggle shows: on + effort, from the plan text. */
export function planRouting(text: string): { on: boolean; effort: string | null } {
  const r = parse(text)?.routing as { mode?: unknown; frontend?: { effort?: unknown } } | undefined;
  return { on: r?.mode === 'by-area', effort: typeof r?.frontend?.effort === 'string' ? r.frontend.effort : null };
}

/** "Hydrogen high", "Claude Code · medium": the model and effort part of a step badge. */
export function routeModelLabel(r: Pick<NodeRoute, 'kind' | 'model' | 'effort'>): string {
  if (r.kind === 'agent-cli') {
    const m = r.model ?? AGY_BASE_MODEL;
    const fixed = /^gemini-4-hydrogen-(low|medium|high|xhigh)$/.exec(m);
    if (fixed) return `Hydrogen ${fixed[1]}`;
    return m === AGY_BASE_MODEL ? `Hydrogen${r.effort ? ` ${r.effort}` : ''}` : `${m}${r.effort ? ` ${r.effort}` : ''}`;
  }
  return `${r.model ?? 'Claude Code'}${r.effort ? ` · ${r.effort}` : ''}`;
}

/** A model an agent CLI offers the signed-in account (providers:catalog), and the efforts it takes. */
export type CatalogModel = { id: string; label: string; efforts: string[] };
export type CatalogAgent = { kind: 'claude-code' | 'agent-cli'; installed: boolean; signedIn: boolean | null; plan: string | null; models: CatalogModel[]; source: 'cli' | 'built-in' | 'none'; note: string | null };

/** The effort to keep when the model changes: the same level if the model takes it, else the closest lower one, else its highest. */
export function fitEffort(model: CatalogModel | undefined, wanted: string | null | undefined): string | undefined {
  const ef = model?.efforts ?? [];
  if (!ef.length) return undefined;
  if (wanted && ef.includes(wanted)) return wanted;
  const order = ['low', 'medium', 'high', 'xhigh', 'max'];
  const w = wanted ? order.indexOf(wanted) : order.indexOf('high');
  const lower = ef.filter((e) => order.indexOf(e) <= w);
  return lower.length ? lower[lower.length - 1] : ef[ef.length - 1];
}

/**
 * Puts one step on an agent, model and effort the user chose (locked, so routing never moves it); null = Auto.
 * Unlike setPlanNodeAgent, the model comes from what the CLI offers the account, not a fixed id.
 */
export function setPlanNodeChoice(text: string, nodeId: string, choice: { kind: 'claude-code' | 'agent-cli'; model?: string; effort?: string } | null): string | null {
  const p = parse(text);
  const n = p?.nodes?.find((x) => x && x['id'] === nodeId);
  if (!p || !n) return null;
  if (!choice) delete n['agent'];
  else n['agent'] = { kind: choice.kind, ...(choice.model ? { model: choice.model } : {}), ...(choice.effort ? { effort: choice.effort } : {}), locked: true };
  return dump(p);
}

/** Puts every step on the same choice (or back to Auto). */
export function setAllNodesChoice(text: string, choice: { kind: 'claude-code' | 'agent-cli'; model?: string; effort?: string } | null): string | null {
  const p = parse(text);
  if (!p || !Array.isArray(p.nodes)) return null;
  let out: string | null = text;
  for (const n of p.nodes) {
    const id = n && typeof n['id'] === 'string' ? (n['id'] as string) : null;
    if (id && out) out = setPlanNodeChoice(out, id, choice);
  }
  return out;
}

/** "Pro plan", "plan not reported": what a picker says about the account a CLI is signed in with. */
export function planLabel(a: Pick<CatalogAgent, 'plan' | 'source' | 'models'>): string {
  const plan = a.plan ? `${a.plan.charAt(0).toUpperCase()}${a.plan.slice(1)} plan` : null;
  const models = a.source === 'cli' ? `${a.models.length} model${a.models.length === 1 ? '' : 's'} listed for your account` : a.source === 'built-in' ? "Orbyte's model list" : 'models unknown';
  return plan ? `${plan} · ${models}` : models;
}

export type StepCheckId = 'lint' | 'typecheck' | 'test' | 'build';
export const STEP_CHECK_IDS: StepCheckId[] = ['lint', 'typecheck', 'test', 'build'];
/** What happens after each step, and how many steps may run at once, as the plan text says it. */
export type AfterStep = { checks: StepCheckId[]; fixAttempts: number; review: boolean; concurrency: number; parallelReady: boolean };

export function planAfterStep(text: string): AfterStep | null {
  const p = parse(text);
  if (!p) return null;
  const checks = Array.isArray(p['checks']) ? (p['checks'] as unknown[]).filter((c): c is StepCheckId => STEP_CHECK_IDS.includes(c as StepCheckId)) : [];
  const fix = typeof p['fixAttempts'] === 'number' ? (p['fixAttempts'] as number) : 2;
  const conc = typeof p['concurrency'] === 'number' ? (p['concurrency'] as number) : 2;
  const nodes = Array.isArray(p.nodes) ? p.nodes : [];
  const parallelReady = nodes.length > 1 && nodes.every((n) => n && Array.isArray(n['ownedPaths']) && (n['ownedPaths'] as unknown[]).length > 0);
  return { checks, fixAttempts: fix, review: p['review'] === true, concurrency: conc, parallelReady };
}

/** Writes the after-step settings into the plan text (defaults are left out, so plans stay short). */
export function setAfterStep(text: string, patch: Partial<Pick<AfterStep, 'checks' | 'fixAttempts' | 'review' | 'concurrency'>>): string | null {
  const p = parse(text);
  if (!p) return null;
  if (patch.checks) {
    const ordered = STEP_CHECK_IDS.filter((c) => patch.checks!.includes(c));
    if (ordered.length) p['checks'] = ordered;
    else delete p['checks'];
  }
  if (patch.fixAttempts !== undefined) {
    if (patch.fixAttempts === 2) delete p['fixAttempts'];
    else p['fixAttempts'] = patch.fixAttempts;
  }
  if (patch.review !== undefined) {
    if (patch.review) p['review'] = true;
    else delete p['review'];
  }
  if (patch.concurrency !== undefined) p['concurrency'] = patch.concurrency;
  return dump(p);
}

// The form view of a plan (PlanSteps.tsx). The JSON text stays the single source; every edit goes through it, so unknown fields survive.

export interface PlanStep {
  id: string;
  title: string;
  prompt: string;
  dependsOn: string[];
  ownedPaths: string[];
}
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** Null when the text is not a plan with a list of steps that each have their own id. */
export function planSteps(text: string): { title: string; steps: PlanStep[] } | null {
  const p = parse(text);
  if (!p || !Array.isArray(p.nodes) || !p.nodes.every((n) => n && typeof n === 'object' && typeof n.id === 'string')) return null;
  const steps = p.nodes.map((n) => ({ id: str(n.id), title: str(n.title), prompt: str(n.prompt), dependsOn: strings(n.dependsOn), ownedPaths: strings(n.ownedPaths) }));
  return new Set(steps.map((s) => s.id)).size === steps.length ? { title: str(p.title), steps } : null;
}

/** The first thing still missing from a plan made in the form, in plain words; the backend checks everything else. */
export function planProblem(text: string): string | null {
  const plan = planSteps(text);
  if (!plan) return null;
  if (!plan.title.trim()) return 'Give the mission a name.';
  for (const [i, s] of plan.steps.entries()) {
    if (!s.title.trim()) return `Step ${i + 1} needs a name.`;
    if (!s.prompt.trim()) return `Step ${i + 1} (${s.title}) needs instructions.`;
  }
  return null;
}

export function setPlanTitle(text: string, title: string): string | null {
  const p = parse(text);
  return p && dump({ ...p, title });
}

export function updatePlanStep(text: string, id: string, patch: Partial<Omit<PlanStep, 'id'>>): string | null {
  const p = parse(text);
  const node = p?.nodes?.find((n) => n.id === id);
  if (!p || !node) return null;
  Object.assign(node, patch);
  return dump(p);
}

/** Adds an empty step after the last one, waiting for it unless told otherwise. */
export function addPlanStep(text: string): string | null {
  const p = parse(text);
  if (!p) return null;
  const nodes = Array.isArray(p.nodes) ? p.nodes : [];
  const ids = new Set(nodes.map((n) => n.id));
  let i = nodes.length + 1;
  while (ids.has(`step-${i}`)) i++;
  const last = nodes[nodes.length - 1];
  p.nodes = [...nodes, { id: `step-${i}`, title: '', prompt: '', ...(last ? { dependsOn: [last.id] } : {}) }];
  return dump(p);
}

/** Removes a step; steps that waited for it now wait for whatever it waited for. */
export function removePlanStep(text: string, id: string): string | null {
  const p = parse(text);
  const gone = p?.nodes?.find((n) => n.id === id);
  if (!p?.nodes || !gone) return null;
  p.nodes = p.nodes.filter((n) => n !== gone);
  for (const n of p.nodes) {
    const deps = strings(n.dependsOn);
    if (deps.includes(id)) n.dependsOn = [...new Set([...deps.filter((d) => d !== id), ...strings(gone.dependsOn)])];
  }
  return dump(p);
}

/** Steps `id` may wait for: every other step that does not already wait for it, directly or through others. */
export function possibleParents(steps: PlanStep[], id: string): PlanStep[] {
  const after = new Set([id]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const s of steps) if (!after.has(s.id) && s.dependsOn.some((d) => after.has(d))) grew = !!after.add(s.id);
  }
  return steps.filter((s) => !after.has(s.id));
}
