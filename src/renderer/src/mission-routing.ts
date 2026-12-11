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
