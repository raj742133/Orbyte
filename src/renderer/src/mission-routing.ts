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
