// Per-step agent, model and effort for a mission plan. The choices come from what each CLI offers the signed-in
// account (providers:catalog): Antigravity lists its models with `agy models`; Claude Code reports its plan.
// Nothing here runs anything; it edits the plan text, and main validates the plan again on check and start.
import type { NodeRoute } from '../../shared/schemas/mission';
import { fitEffort, type CatalogAgent } from './mission-routing';

export type StepChoice = { kind: 'claude-code' | 'agent-cli'; model?: string; effort?: string } | null;
const NAME = { 'claude-code': 'Claude Code', 'agent-cli': 'Antigravity' } as const;

/** Usable = installed, not known to be signed out, and connected in Orbyte. */
export function usableAgents(catalog: CatalogAgent[] | null, connected: Set<string>): CatalogAgent[] {
  return (catalog ?? []).filter((a) => a.installed && a.signedIn !== false && connected.has(a.kind));
}

export function StepAgentPicker(props: { id: string; route: Pick<NodeRoute, 'kind' | 'model' | 'effort' | 'source'>; agents: CatalogAgent[]; onChange: (c: StepChoice) => void }) {
  const { id, route, agents } = props;
  const locked = route.source === 'locked';
  const agent = agents.find((a) => a.kind === route.kind);
  const models = agent?.models ?? [];
  const model = models.find((m) => m.id === route.model);
  // A saved model the account no longer lists stays visible (marked) rather than silently changing.
  const unlisted = locked && route.model && !models.some((m) => m.id === route.model) ? route.model : null;
  const efforts = model?.efforts ?? [];

  const pick = (kind: 'claude-code' | 'agent-cli', modelId?: string, effort?: string | null) => {
    const a = agents.find((x) => x.kind === kind);
    const m = a?.models.find((x) => x.id === modelId) ?? a?.models[0];
    props.onChange({ kind, ...(m ? { model: m.id } : {}), ...(fitEffort(m, effort ?? route.effort) ? { effort: fitEffort(m, effort ?? route.effort) } : {}) });
  };

  return (
    <span className="step-agent" role="group" aria-label={`Agent, model and effort for ${id}`}>
      <select className="pill-select" aria-label={`Agent for ${id}`} value={locked ? route.kind : 'auto'} onChange={(e) => (e.target.value === 'auto' ? props.onChange(null) : pick(e.target.value as 'claude-code' | 'agent-cli'))}>
        <option value="auto">Auto</option>
        {(['claude-code', 'agent-cli'] as const).map((k) => (
          <option key={k} value={k} disabled={!agents.some((a) => a.kind === k)}>
            {NAME[k]}
          </option>
        ))}
      </select>
      {locked && (models.length || unlisted) ? (
        <select className="pill-select" aria-label={`Model for ${id}`} value={route.model ?? ''} onChange={(e) => pick(route.kind, e.target.value)}>
          {unlisted ? <option value={unlisted}>{unlisted} (not listed for your account)</option> : null}
          {models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </select>
      ) : null}
      {locked && efforts.length ? (
        <select className="pill-select" aria-label={`Effort for ${id}`} value={route.effort && efforts.includes(route.effort) ? route.effort : (fitEffort(model, route.effort) ?? '')} onChange={(e) => pick(route.kind, route.model, e.target.value)}>
          {efforts.map((x) => (
            <option key={x} value={x}>
              {x}
            </option>
          ))}
        </select>
      ) : null}
    </span>
  );
}
