// Mission Control (Phase 9 pilot): one agent at a time, each step in its own git worktree. The user writes a plan,
// checks it, starts it, then reviews each finished step's diff and chooses to merge it (uncommitted) or discard it.
// All privileged work and every confirmation happen in the main process; this panel only shows state.
import { Button } from '@astryxdesign/core/Button';
import { useCallback, useEffect, useState } from 'react';
import { useApi, useProjectId } from './project-api';
import { QueuedBanner, QueueRunButton, useQueuedRun } from './QueuedRun';
import { Icon } from './icons';
import type { MissionStatus, NodeRoute, StepVerify } from '../../shared/schemas/mission';
import { AGY_EFFORTS } from '../../shared/agy-models';
import { AGENT_NAME, ProviderLogo } from './provider-logos';
import { planAfterStep, planLabel, planRouting, planProblem, planSteps, routeModelLabel, setAfterStep, setAllNodesChoice, setPlanNodeChoice, setPlanRouting, STEP_CHECK_IDS, type AfterStep, type CatalogAgent, type StepCheckId } from './mission-routing';
import { PlanSteps } from './PlanSteps';
import { StepAgentPicker, usableAgents } from './StepAgentPicker';
import type { PatchArtifact } from '../../shared/schemas/agent';

import { BUILT_IN, deleteTemplate, fillTemplate, loadSaved, saveTemplate, type MissionTemplate } from './mission-templates';

const SAMPLE = JSON.stringify({ title: 'Example mission', nodes: [{ id: 'docs', title: 'Update the docs', prompt: 'Improve README.md wording.', ownedPaths: ['README.md'] }] }, null, 2);

export function MissionPanel({ defaultOpen = false }: { defaultOpen?: boolean } = {}) {
  const api = useApi();
  const [open, setOpen] = useState(defaultOpen);
  const [text, setText] = useState(SAMPLE);
  const [jsonOpen, setJsonOpen] = useState(false);
  const [saved, setSaved] = useState<MissionTemplate[]>(() => loadSaved());
  const [tplId, setTplId] = useState('');
  const [tplParams, setTplParams] = useState<Record<string, string>>({});
  const templates = [...BUILT_IN, ...saved];
  const tpl = templates.find((t) => t.id === tplId) ?? null;
  const useTemplate = () => {
    if (!tpl) return;
    setText(fillTemplate(tpl.plan, tpl.params.map((p) => ({ ...p, value: tplParams[p.key] ?? p.value }))));
  };
  const [providerId, setProviderId] = useState<string | null>(null);
  const [agyId, setAgyId] = useState<string | null>(null);
  const [connected, setConnected] = useState<Set<string>>(new Set());
  const [providers, setProviders] = useState<{ id: string; kind: string; label: string }[]>([]);
  const [catalog, setCatalog] = useState<CatalogAgent[] | null>(null);
  const [preview, setPreview] = useState<Record<string, NodeRoute> | null>(null);
  const routing = planRouting(text);
  const [missions, setMissions] = useState<MissionStatus[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [diff, setDiff] = useState<{ key: string; patch: string; truncated: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<{ taskId: string; patch: PatchArtifact }[]>([]);

  const refresh = useCallback(async () => {
    const r = await api.missions.list();
    if (r.ok) setMissions(r.data);
    const p = await api.approvals.pending();
    if (p.ok) setPending(p.data);
  }, [api]);

  const owner = (taskId: string) => {
    for (const m of missions) for (const [id, n] of Object.entries(m.nodes)) if (n.taskId === taskId) return `${m.missionId} / ${id}`;
    return null;
  };
  const decide = async (item: { taskId: string; patch: PatchArtifact }, decision: 'approve' | 'reject') => {
    const r = await api.approvals.decide({ taskId: item.taskId, patchId: item.patch.id, decision });
    if (!r.ok) setNote(r.message);
    void refresh();
  };

  useEffect(() => {
    if (!open) return;
    void refresh();
    void api.providers.list().then((r) => {
      if (!r.ok) return;
      // Planning and the default go to Claude Code when it is connected; Antigravity is the frontend target for routing.
      const on = r.data.filter((p) => p.enabled);
      setProviderId((on.find((p) => p.kind === 'claude-code') ?? on.find((p) => p.kind === 'agent-cli'))?.id ?? null);
      setAgyId(on.find((p) => p.kind === 'agent-cli')?.id ?? null);
      setConnected(new Set(on.map((p) => p.kind)));
      setProviders(on.filter((p) => p.kind === 'claude-code' || p.kind === 'agent-cli').map((p) => ({ id: p.id, kind: p.kind, label: p.label })));
    });
    // What each CLI offers the signed-in account: plan, models, efforts. Read once per opening (agy models takes a moment).
    void api.providers.catalog().then((r) => setCatalog(r.ok ? r.data.agents : []));
    const t = setInterval(() => void refresh(), 2000);
    return () => clearInterval(t);
  }, [open, api, refresh]);

  // Where each step would run: recomputed in main from the plan text (debounced); nothing runs.
  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => {
      let plan: unknown;
      try {
        plan = JSON.parse(text);
      } catch {
        return setPreview(null);
      }
      void api.missions.route({ plan: plan as never, ...(providerId ? { providerId } : {}) }).then((r) => setPreview(r.ok ? r.data.nodes : null));
    }, 250);
    return () => clearTimeout(t);
  }, [open, text, providerId, api]);
  const agents = usableAgents(catalog, connected);
  const edit = (next: string | null) => (next === null ? setNote('The plan is not valid JSON.') : setText(next));
  const setNodeAgent = async (missionId: string, nodeId: string, agent: { kind: 'claude-code' | 'agent-cli' } | null) => {
    const r = await api.missions.setNodeAgent({ missionId, nodeId, agent });
    if (!r.ok) setNote(r.message);
    void refresh();
  };

  const parse = (from = text): unknown | null => {
    const problem = planProblem(from);
    if (problem) {
      setNote(problem);
      return null;
    }
    try {
      return JSON.parse(from);
    } catch {
      setNote('The plan is not valid JSON.');
      return null;
    }
  };
  const check = async () => {
    const plan = parse();
    if (!plan) return;
    const r = await api.missions.check({ plan: plan as never });
    setNote(!r.ok ? r.message : r.data.ok ? `Plan is valid. Order: ${r.data.order.join(' → ')}` : r.data.errors.join(' '));
  };
  const start = async (from = text) => {
    const plan = parse(from);
    if (!plan || !providerId) return setNote(providerId ? null : 'Connect an agent in the Assistant first.');
    setBusy(true);
    const r = await api.missions.start({ providerId, plan: plan as never });
    setBusy(false);
    setNote(r.ok ? `Started ${r.data.missionId}` : r.message);
    void refresh();
  };
  // "Start later", for example when the usage limit resets. Starting still asks you to confirm, as it always does.
  const projectId = useProjectId();
  const queuedStart = useQueuedRun(
    `mission:${projectId}`,
    (planText) => {
      setText(planText);
      void start(planText);
    },
    (planText) => setText(planText),
  );
  const startKind = providers.find((p) => p.id === providerId)?.kind;
  const review = async (missionId: string, nodeId: string) => {
    const r = await api.missions.review({ missionId, nodeId });
    if (r.ok) setDiff({ key: `${missionId}/${nodeId}`, patch: r.data.patch, truncated: r.data.truncated });
    else setNote(r.message);
  };
  const merge = async (missionId: string, nodeId: string) => {
    const r = await api.missions.apply({ missionId, nodeId });
    if (!r.ok) setNote(r.message);
    else if (r.data.merged) setNote(`Merged ${nodeId} into your working tree, uncommitted. Run checks in Proof Mode: it reports the result as dirty (uncommitted merge) on the current revision.`);
    else setNote(r.data.reason === 'declined' ? 'Not merged.' : r.data.reason === 'empty' ? 'Nothing to merge: this step left no changes on its branch. Your files are unchanged.' : `Not merged (${r.data.reason}): ${r.data.files.join(', ') || 'no files'}. Your files are unchanged.`);
    void refresh();
  };

  return (
    <section className="proof-panel" aria-label="Mission Control">
      <div className="proof-head">
        {defaultOpen ? (
          <strong className="proof-title">
            <Icon name="list" /> Plan
          </strong>
        ) : (
          <button type="button" className="fold-btn" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            <Icon name={open ? 'chevronDown' : 'chevronRight'} />
            <strong>Missions</strong>
          </button>
        )}
      </div>
      {open ? (
        <>
          <p className="small muted">One agent at a time, each in its own git worktree outside your project. A worktree isolates changes for review; it is not a sandbox. Nothing is merged without your yes.</p>
          <DraftPlan
            providers={providers}
            onPlan={(plan, by) => {
              setText(JSON.stringify(plan, null, 2));
              setNote(`Drafted by ${by}. Check the steps, then choose an agent, model and effort for each one below.`);
            }}
            onError={setNote}
          />
          <div className="mission-templates" role="group" aria-label="Mission templates">
            <select className="pill-select" aria-label="Template" value={tplId} onChange={(e) => (setTplId(e.target.value), setTplParams({}))}>
              <option value="">Start from a template…</option>
              {templates.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.builtIn ? t.name : `${t.name} (yours)`}
                </option>
              ))}
            </select>
            {tpl?.params.map((p) => (
              <input key={p.key} className="pill-select" aria-label={p.label} placeholder={p.label} value={tplParams[p.key] ?? p.value} spellCheck={false} onChange={(e) => setTplParams((x) => ({ ...x, [p.key]: e.target.value }))} />
            ))}
            <button type="button" className="btn small" disabled={!tpl} onClick={useTemplate}>Use template</button>
            {tpl && !tpl.builtIn ? (
              <button type="button" className="btn small ghost" onClick={() => (setSaved(deleteTemplate(tpl.id)), setTplId(''))}>Delete</button>
            ) : null}
            <button
              type="button"
              className="btn small ghost"
              title="Keep the plan below as one of your templates"
              onClick={() => {
                let name = 'My mission';
                try {
                  name = String((JSON.parse(text) as { title?: unknown }).title ?? name);
                } catch {
                  /* not valid JSON yet: keep the default name */
                }
                setSaved(saveTemplate(name, text));
                setNote(`Saved “${name}” as a template.`);
              }}
            >
              Save as template
            </button>
          </div>
          <PlanSteps text={text} onEdit={edit} />
          <details className="mission-json" open={jsonOpen || planSteps(text) === null} onToggle={(e) => setJsonOpen(e.currentTarget.open)}>
            <summary>Edit as JSON</summary>
            <textarea className="mission-plan" aria-label="Mission plan (JSON)" value={text} spellCheck={false} rows={8} onChange={(e) => setText(e.target.value)} />
          </details>
          <div className="mission-routing" role="group" aria-label="Step routing">
            <label className="small" title={agyId ? 'Steps whose files are all frontend run on Antigravity; planning and the rest on Claude Code.' : 'Connect Antigravity in the Assistant to route frontend steps to it.'}>
              <input type="checkbox" checked={routing.on} disabled={!agyId} onChange={(e) => edit(setPlanRouting(text, e.target.checked && agyId ? { agyProviderId: agyId, effort: routing.effort ?? 'high' } : null))} /> Route frontend steps to Antigravity
            </label>
            {routing.on && agyId ? (
              <select className="pill-select" aria-label="Antigravity effort" value={routing.effort ?? 'high'} onChange={(e) => edit(setPlanRouting(text, { agyProviderId: agyId, effort: e.target.value }))}>
                {AGY_EFFORTS.map((x) => (
                  <option key={x} value={x}>
                    Hydrogen {x}
                  </option>
                ))}
              </select>
            ) : null}
          </div>
          <AgentPlans catalog={catalog} agents={agents} onAll={(c) => edit(setAllNodesChoice(text, c))} />
          <AfterEachStep after={planAfterStep(text)} canReview={connected.has('claude-code') && connected.has('agent-cli')} onChange={(patch) => edit(setAfterStep(text, patch))} />
          {preview ? (
            <ul className="mission-route-list" aria-label="Where each step runs" data-testid="mission-route-preview">
              {Object.entries(preview).map(([id, r]) => (
                <li key={id} className="mission-route">
                  <RouteBadge route={r} />
                  <strong className="small">{id}</strong>
                  <span className="small muted mission-route-why" title={r.reason}>
                    Why: {r.reason}
                  </span>
                  <StepAgentPicker id={id} route={r} agents={agents} onChange={(c) => edit(setPlanNodeChoice(text, id, c))} />
                </li>
              ))}
            </ul>
          ) : null}
          <div className="mission-actions">
            <Button variant="secondary" label="Check plan" onClick={() => void check()} />
            <Button variant="primary" label={busy ? 'Starting…' : 'Start mission'} onClick={() => void start()} isDisabled={busy} />
            <QueueRunButton kind={startKind === 'agent-cli' ? 'agent-cli' : startKind === 'claude-code' ? 'claude-code' : undefined} what="Start" disabled={busy || !!queuedStart.queued} onQueue={(at) => queuedStart.queue(at, text)} />
          </div>
          {queuedStart.queued ? <QueuedBanner queued={queuedStart.queued} what="This mission starts (you confirm it then)" onCancel={queuedStart.cancel} /> : null}
          {note ? <p className="small" role="status" data-testid="mission-note">{note}</p> : null}
          {pending.length > 0 ? (
            <div className="mission-card" data-testid="mission-approvals">
              <p className="small"><strong>Waiting for your approval</strong> (writes this file only; runs nothing)</p>
              {pending.map((it) => (
                <div key={it.patch.id} className="proof-item">
                  <span className="small"><strong>{it.patch.path}</strong>{owner(it.taskId) ? ` · ${owner(it.taskId)}` : ''}</span>
                  <pre className="proof-evidence">{it.patch.diff}</pre>
                  <span className="mission-actions">
                    <Button variant="ghost" label="Approve and write" onClick={() => void decide(it, 'approve')} />
                    <Button variant="ghost" label="Reject" onClick={() => void decide(it, 'reject')} />
                  </span>
                </div>
              ))}
            </div>
          ) : null}
          {missions.map((m) => (
            <div key={m.missionId} className="mission-card">
              <p className="small">
                <strong>{m.missionId}</strong> {m.running ? '· running' : ''}
                {m.running ? <span className="muted"> Workers ask before writing files; approve below. </span> : null}
                {m.memory ? <span className="muted" data-testid="mission-memory"> Memory pinned: {m.memory.parts.join(', ') || 'none'}. </span> : null}
                {m.running ? <Button variant="ghost" label="Cancel" onClick={() => void api.missions.cancel({ missionId: m.missionId }).then(refresh)} /> : null}
                {!m.running && Object.values(m.nodes).some((n) => n.branch) ? (
                  <Button variant="ghost" label="Delete worktrees" onClick={() => void api.missions.discard({ missionId: m.missionId }).then(refresh)} />
                ) : null}
              </p>
              <ul className="proof-list">
                {Object.entries(m.nodes).map(([id, n]) => (
                  <li key={id} className="proof-item">
                    {n.route ? <RouteBadge route={n.route} /> : null}
                    <span className="small">
                      <strong>{id}</strong> {n.state}
                      {n.merged ? ' · merged' : ''}
                      {n.error ? ` · ${n.error}` : ''}
                      {n.changed.length ? ` · ${n.changed.length} file(s)` : n.state === 'done' ? ' · no changes (nothing to merge)' : ''}
                    </span>
                    {n.route ? (
                      <span className="small muted mission-route-why" title={n.route.reason}>
                        Why: {n.route.reason}
                      </span>
                    ) : null}
                    {n.verify ? <VerifyLine id={id} v={n.verify} /> : null}
                    {n.route?.awaitingFallback ? (
                      <span className="mission-fallback" role="group" aria-label={`${id}: Antigravity failed`}>
                        <span className="small">Antigravity failed{n.route.fallback ? `: ${n.route.fallback.error}` : ''}. Nothing was retried.</span>
                        <Button variant="secondary" label="Retry on Claude Code" onClick={() => void setNodeAgent(m.missionId, id, { kind: 'claude-code' })} />
                        <Button variant="ghost" label="Give up" onClick={() => void setNodeAgent(m.missionId, id, null)} />
                      </span>
                    ) : null}
                    {m.running && n.state === 'pending' ? (
                      <select className="pill-select" aria-label={`Agent for ${id}`} value={n.route?.kind ?? 'claude-code'} onChange={(e) => void setNodeAgent(m.missionId, id, { kind: e.target.value as 'claude-code' | 'agent-cli' })}>
                        <option value="claude-code">Claude Code</option>
                        <option value="agent-cli" disabled={!agyId}>
                          Antigravity
                        </option>
                      </select>
                    ) : null}
                    {n.state === 'done' && n.branch && !m.running ? (
                      <span className="mission-actions">
                        <Button variant="ghost" label="Review diff" onClick={() => void review(m.missionId, id)} />
                        {!n.merged ? <Button variant="ghost" label="Merge" onClick={() => void merge(m.missionId, id)} /> : null}
                      </span>
                    ) : null}
                    {diff?.key === `${m.missionId}/${id}` ? (
                      <pre className="proof-evidence">
                        {diff.patch}
                        {diff.truncated ? '\n… diff truncated' : ''}
                      </pre>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </>
      ) : null}
    </section>
  );
}

/** Provider logo + model/effort for a step; the agent name is the logo's label. */
function RouteBadge({ route }: { route: Pick<NodeRoute, 'kind' | 'model' | 'effort' | 'source'> }) {
  return (
    <span className="mission-route-badge" data-kind={route.kind} title={`${AGENT_NAME[route.kind]}${route.source === 'locked' ? ' (chosen for this step)' : ''}`}>
      <ProviderLogo kind={route.kind} size="sm" label={AGENT_NAME[route.kind]} />
      <span>{routeModelLabel(route)}</span>
    </span>
  );
}

/** What each CLI's account offers, and one control to put every step on the same agent. */
function AgentPlans({ catalog, agents, onAll }: { catalog: CatalogAgent[] | null; agents: CatalogAgent[]; onAll: (c: { kind: 'claude-code' | 'agent-cli'; model?: string; effort?: string } | null) => void }) {
  if (!catalog) return <p className="small muted" data-testid="agent-plans">Checking which models your agents offer…</p>;
  const shown = catalog.filter((a) => a.installed);
  return (
    <div className="agent-plans" data-testid="agent-plans">
      <ul className="agent-plan-list" aria-label="Your agents">
        {shown.length === 0 ? <li className="small muted">No agent CLI found. Install Claude Code or Antigravity to run missions.</li> : null}
        {shown.map((a) => (
          <li key={a.kind} className="small" title={a.note ?? undefined}>
            <ProviderLogo kind={a.kind} size="sm" label={AGENT_NAME[a.kind]} /> <strong>{AGENT_NAME[a.kind]}</strong>{' '}
            <span className="muted">{a.signedIn === false ? 'signed out' : planLabel(a)}{agents.some((x) => x.kind === a.kind) ? '' : a.signedIn === false ? '' : ' · not connected in the Assistant'}</span>
          </li>
        ))}
      </ul>
      {agents.length ? (
        <label className="small">
          Every step:{' '}
          <select
            className="pill-select"
            aria-label="Agent for every step"
            value=""
            onChange={(e) => {
              const v = e.target.value;
              if (!v) return;
              if (v === 'auto') return onAll(null);
              const [kind, model] = v.split('|') as ['claude-code' | 'agent-cli', string];
              const m = agents.find((a) => a.kind === kind)?.models.find((x) => x.id === model);
              onAll({ kind, ...(m ? { model: m.id } : {}), ...(m?.efforts.length ? { effort: m.efforts.includes('high') ? 'high' : m.efforts[m.efforts.length - 1] } : {}) });
            }}
          >
            <option value="">Choose…</option>
            <option value="auto">Auto (by area)</option>
            {agents.map((a) =>
              a.models.map((m) => (
                <option key={`${a.kind}|${m.id}`} value={`${a.kind}|${m.id}`}>
                  {AGENT_NAME[a.kind]}: {m.label}
                </option>
              )),
            )}
          </select>
        </label>
      ) : null}
    </div>
  );
}

/** "Describe the goal": an agent splits it into phases and fills in the plan. Runs nothing; the plan is shown for review. */
function DraftPlan({ providers, onPlan, onError }: { providers: { id: string; kind: string; label: string }[]; onPlan: (plan: unknown, by: string) => void; onError: (m: string) => void }) {
  const api = useApi();
  const [goal, setGoal] = useState('');
  const [by, setBy] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const pid = providers.some((p) => p.id === by) ? by : (providers[0]?.id ?? '');
  const draft = async () => {
    if (!pid || goal.trim().length < 3) return;
    setBusy(true);
    const r = await api.missions.draftPlan({ providerId: pid, goal: goal.trim() });
    setBusy(false);
    if (r.ok) onPlan(r.data.plan, r.data.providerLabel);
    else onError(r.message);
  };
  return (
    <div className="mission-draft" role="group" aria-label="Draft a plan from a goal">
      <textarea className="mission-goal" aria-label="What should the mission do?" placeholder="Describe the goal, for example: add a 10% discount at checkout and show the saving on the cart badge" rows={2} value={goal} maxLength={4000} onChange={(e) => setGoal(e.target.value)} />
      <div className="mission-actions">
        {providers.length > 1 ? (
          <select className="pill-select" aria-label="Agent that drafts the plan" value={pid} onChange={(e) => setBy(e.target.value)}>
            {providers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
        ) : null}
        <Button variant="secondary" label={busy ? 'Drafting…' : 'Draft plan'} onClick={() => void draft()} isDisabled={busy || !pid || goal.trim().length < 3} />
        {!providers.length ? <span className="small muted">Connect Claude Code or Antigravity in the Assistant to draft plans.</span> : null}
      </div>
    </div>
  );
}

const CHECK_LABEL: Record<StepCheckId, string> = { lint: 'Lint', typecheck: 'Typecheck', test: 'Tests', build: 'Build' };

/** After each step: which project checks run (with fixes), whether the other agent reviews, and how many steps at once. */
function AfterEachStep({ after, canReview, onChange }: { after: AfterStep | null; canReview: boolean; onChange: (p: Partial<Pick<AfterStep, 'checks' | 'fixAttempts' | 'review' | 'concurrency'>>) => void }) {
  if (!after) return null;
  const toggle = (c: StepCheckId, on: boolean) => onChange({ checks: on ? [...after.checks, c] : after.checks.filter((x) => x !== c) });
  return (
    <fieldset className="mission-after" data-testid="mission-after">
      <legend className="small">After each step</legend>
      <div className="mission-after-row" role="group" aria-label="Checks after each step">
        <span className="small">Run</span>
        {STEP_CHECK_IDS.map((c) => (
          <label key={c} className="small mission-check">
            <input type="checkbox" aria-label={`Run ${CHECK_LABEL[c]} after each step`} checked={after.checks.includes(c)} onChange={(e) => toggle(c, e.target.checked)} /> {CHECK_LABEL[c]}
          </label>
        ))}
      </div>
      {after.checks.length ? (
        <label className="small mission-after-row">
          If they fail, the agent fixes it up to{' '}
          <select className="pill-select" aria-label="Fix attempts" value={after.fixAttempts} onChange={(e) => onChange({ fixAttempts: Number(e.target.value) })}>
            {[0, 1, 2, 3].map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>{' '}
          time(s). Checks are your package.json scripts, run in the step&apos;s worktree.
        </label>
      ) : null}
      <label className="small mission-after-row">
        <input type="checkbox" aria-label="Second opinion on each step" checked={after.review} disabled={!canReview && !after.review} onChange={(e) => onChange({ review: e.target.checked })} /> Second opinion: the other agent reviews each step&apos;s diff, and its issues go back to the step&apos;s agent once.
        {!canReview ? <span className="muted"> Needs both Claude Code and Antigravity connected.</span> : null}
      </label>
      <label className="small mission-after-row">
        Steps at once{' '}
        <select className="pill-select" aria-label="Steps at once" value={after.concurrency} onChange={(e) => onChange({ concurrency: Number(e.target.value) })}>
          {[1, 2, 3].map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
        <span className="muted"> {after.concurrency > 1 ? (after.parallelReady ? 'Steps that do not depend on each other run side by side, each in its own worktree.' : 'Runs one at a time until every step lists the files it owns (ownedPaths).') : 'One step at a time.'}</span>
      </label>
    </fieldset>
  );
}

const STATE_WORD: Record<string, string> = { passed: 'passed', failed: 'failed', skipped: 'no script', unverified: 'not verified' };

/** One step's checks, fixes and review, as the status reports them. */
function VerifyLine({ id, v }: { id: string; v: StepVerify }) {
  const phase = v.phase === 'checking' ? 'Running checks…' : v.phase === 'fixing' ? `Fixing (attempt ${v.fixes})…` : v.phase === 'reviewing' ? 'Second opinion…' : null;
  const checks = v.checks.map((c) => `${CHECK_LABEL[c.id as StepCheckId] ?? c.id} ${STATE_WORD[c.state] ?? c.state}`).join(', ');
  return (
    <span className={`small mission-verify mission-verify-${v.verdict ?? 'none'}`} data-testid={`verify-${id}`}>
      {phase ?? (v.verdict === 'unavailable' ? 'Checks could not run here.' : checks ? `Checks: ${checks}.` : '')}
      {v.fixes && !phase ? ` ${v.fixes} fix${v.fixes === 1 ? '' : 'es'}.` : ''}
      {v.review ? (
        <span className="mission-review" title={v.review.notes}>
          {' '}
          {v.review.verdict === 'ok' ? `Review by ${AGENT_NAME[v.review.by ?? 'claude-code']}: no issues.` : v.review.verdict === 'changes' ? `Review by ${AGENT_NAME[v.review.by ?? 'claude-code']} found issues${v.fixes ? '; sent back once' : ''}.` : v.review.verdict === 'skipped' ? `No review: ${v.review.notes}` : `Review unclear.`}
        </span>
      ) : null}
      {v.review && v.review.verdict !== 'skipped' && v.review.notes ? (
        <details className="mission-review-notes">
          <summary className="small muted">Review notes</summary>
          <pre className="proof-evidence">{v.review.notes}</pre>
        </details>
      ) : null}
    </span>
  );
}
