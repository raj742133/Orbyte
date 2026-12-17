// @vitest-environment jsdom
// Missions routing UI (D): plan-JSON helpers, the per-step route preview with logo/model/effort/why and override, and the
// "Retry on Claude Code" prompt for a step paused after an Antigravity failure. The bridge is faked; main is covered by
// tests/integration/mission-routing.test.ts.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MissionPanel } from '../../../src/renderer/src/MissionPanel';
import { ApiContext } from '../../../src/renderer/src/project-api';
import { fitEffort, planAfterStep, planLabel, setAfterStep, planRouting, routeModelLabel, setAllNodesChoice, setPlanNodeAgent, setPlanNodeChoice, setPlanRouting } from '../../../src/renderer/src/mission-routing';
import type { OrbyteBridge } from '../../../src/shared/ipc/api';

const ok = <T,>(data: T) => Promise.resolve({ ok: true as const, data });
const AGY = '00000000-0000-4000-8000-0000000000a1';
const CLAUDE = '00000000-0000-4000-8000-0000000000c1';
const PLAN = JSON.stringify({ title: 't', nodes: [{ id: 'ui', title: 'UI', prompt: 'p', ownedPaths: ['src/renderer/a.tsx'] }] });

describe('plan helpers', () => {
  it('turns routing on and off and locks a step', () => {
    const on = setPlanRouting(PLAN, { agyProviderId: AGY, effort: 'xhigh' })!;
    expect(JSON.parse(on).routing).toEqual({ mode: 'by-area', frontend: { providerId: AGY, model: 'gemini-4-hydrogen', effort: 'xhigh' } });
    expect(planRouting(on)).toEqual({ on: true, effort: 'xhigh' });
    expect(JSON.parse(setPlanRouting(on, null)!).routing).toBeUndefined();
    const locked = setPlanNodeAgent(PLAN, 'ui', 'claude-code')!;
    expect(JSON.parse(locked).nodes[0].agent).toEqual({ kind: 'claude-code', locked: true });
    expect(JSON.parse(setPlanNodeAgent(locked, 'ui', 'auto')!).nodes[0].agent).toBeUndefined();
    expect(setPlanNodeAgent('{nope', 'ui', 'auto')).toBeNull();
    expect(setPlanNodeAgent(PLAN, 'missing', 'auto')).toBeNull();
  });
  it('labels model and effort', () => {
    expect(routeModelLabel({ kind: 'agent-cli', model: 'gemini-4-hydrogen', effort: 'high' })).toBe('Hydrogen high');
    expect(routeModelLabel({ kind: 'claude-code', effort: 'medium' })).toBe('Claude Code · medium');
  });
});

afterEach(cleanup);

// An Antigravity account on a plan that lists Neon and Carbon, and a Claude Pro account.
const CATALOG = [
  { kind: 'claude-code', installed: true, signedIn: true, plan: 'pro', source: 'built-in', note: null, models: [{ id: 'claude-opus-5-5', label: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }, { id: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5', efforts: [] }] },
  { kind: 'agent-cli', installed: true, signedIn: true, plan: null, source: 'cli', note: null, models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'high'] }, { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', efforts: [] }] },
];

function mount(missions: unknown[]) {
  const setNodeAgent = vi.fn(() => ok({ missionId: 'm1', running: true, nodes: {} }));
  const api = {
    missions: {
      list: vi.fn(() => ok(missions)),
      route: vi.fn(() => ok({ nodes: { ui: { kind: 'agent-cli', model: 'gemini-4-hydrogen', effort: 'high', reason: 'matched src/renderer/a.tsx', matched: ['src/renderer/a.tsx'], source: 'by-area' } } })),
      setNodeAgent,
      draftPlan: vi.fn(() => ok({ plan: { title: 'Discount', nodes: [{ id: 'api', title: 'Backend: discount()', prompt: 'Add discount()', dependsOn: [], ownedPaths: ['src/cart.ts'] }] }, providerLabel: 'Claude Code' })),
      check: vi.fn(),
      start: vi.fn(),
      cancel: vi.fn(() => ok({ cancelled: true })),
    },
    approvals: { pending: vi.fn(() => ok([])), decide: vi.fn() },
    providers: {
      list: vi.fn(() => ok([{ id: CLAUDE, kind: 'claude-code', label: 'Claude Code', enabled: true }, { id: AGY, kind: 'agent-cli', label: 'Antigravity', enabled: true }])),
      catalog: vi.fn(() => ok({ agents: CATALOG })),
    },
  } as unknown as OrbyteBridge;
  render(
    <ApiContext.Provider value={api}>
      <MissionPanel defaultOpen />
    </ApiContext.Provider>,
  );
  return { api, setNodeAgent };
}

describe('MissionPanel routing', () => {
  it('shows each step with its provider logo, model, effort and why', async () => {
    mount([]);
    const list = await screen.findByTestId('mission-route-preview');
    await screen.findByLabelText('Agent for every step');
    expect(list.textContent).toContain('Hydrogen high');
    expect(list.textContent).toContain('Why: matched src/renderer/a.tsx');
    expect(screen.getAllByRole('img', { name: 'Antigravity' }).length).toBeGreaterThan(0);
    // Locking a step to Claude Code rewrites the plan JSON.
    fireEvent.change(screen.getByLabelText('Mission plan (JSON)'), { target: { value: PLAN } });
    fireEvent.change(screen.getByLabelText('Agent for ui'), { target: { value: 'claude-code' } });
    expect(JSON.parse((screen.getByLabelText('Mission plan (JSON)') as HTMLTextAreaElement).value).nodes[0].agent).toEqual({ kind: 'claude-code', model: 'claude-opus-5-5', effort: 'high', locked: true });
  });

  it('a step paused after an Antigravity failure asks first: Retry on Claude Code', async () => {
    const { setNodeAgent } = mount([
      { missionId: 'm1', running: true, nodes: { ui: { state: 'running', attempts: 1, changed: [], route: { kind: 'agent-cli', model: 'gemini-4-hydrogen', effort: 'high', reason: 'matched src/renderer/a.tsx', matched: [], source: 'by-area', awaitingFallback: true, fallback: { from: 'agent-cli', error: 'Agent run failed', at: 1 } } } } },
    ]);
    const group = await screen.findByRole('group', { name: 'ui: Antigravity failed' });
    expect(group.textContent).toContain('Nothing was retried');
    fireEvent.click(screen.getByRole('button', { name: 'Retry on Claude Code' }));
    await waitFor(() => expect(setNodeAgent).toHaveBeenCalledWith({ missionId: 'm1', nodeId: 'ui', agent: { kind: 'claude-code' } }));
    fireEvent.click(screen.getByRole('button', { name: 'Give up' }));
    await waitFor(() => expect(setNodeAgent).toHaveBeenCalledWith({ missionId: 'm1', nodeId: 'ui', agent: null }));
  });

  it('lists what each account offers and lets every step pick any agent, model and effort', async () => {
    mount([]);
    await waitFor(() => expect(screen.getByTestId('agent-plans').textContent).toContain('Pro plan'));
    expect(screen.getByTestId('agent-plans').textContent).toContain('2 models listed for your account');
    const every = screen.getByLabelText('Agent for every step') as HTMLSelectElement;
    expect([...every.options].map((o) => o.textContent)).toEqual(['Choose…', 'Auto (by area)', 'Claude Code: Opus 5.5', 'Claude Code: Haiku 4.5', 'Antigravity: Gemini 4 Neon', 'Antigravity: Gemini 4 Carbon']);
    fireEvent.change(screen.getByLabelText('Mission plan (JSON)'), { target: { value: PLAN } });
    fireEvent.change(every, { target: { value: 'agent-cli|gemini-4-neon' } });
    expect(JSON.parse((screen.getByLabelText('Mission plan (JSON)') as HTMLTextAreaElement).value).nodes[0].agent).toEqual({ kind: 'agent-cli', model: 'gemini-4-neon', effort: 'high', locked: true });
  });
});

describe('drafting a plan from a goal', () => {
  it('asks the chosen agent and puts the plan in the editor for review', async () => {
    const { api } = mount([]);
    const button = await screen.findByRole('button', { name: 'Draft plan' });
    expect((button as HTMLButtonElement).disabled || button.getAttribute('aria-disabled') === 'true').toBe(true);
    fireEvent.change(screen.getByLabelText('What should the mission do?'), { target: { value: 'Add a discount at checkout' } });
    await waitFor(() => expect(screen.getByLabelText('Agent that drafts the plan')).toBeTruthy());
    fireEvent.change(screen.getByLabelText('Agent that drafts the plan'), { target: { value: AGY } });
    fireEvent.click(screen.getByRole('button', { name: 'Draft plan' }));
    await waitFor(() => expect(api.missions.draftPlan).toHaveBeenCalledWith({ providerId: AGY, goal: 'Add a discount at checkout' }));
    await waitFor(() => expect(JSON.parse((screen.getByLabelText('Mission plan (JSON)') as HTMLTextAreaElement).value).title).toBe('Discount'));
    expect(screen.getByTestId('mission-note').textContent).toContain('Drafted by Claude Code');
  });
});

describe('per-step choice helpers', () => {
  const plan = JSON.stringify({ title: 't', nodes: [{ id: 'a', title: 'A', prompt: 'p' }, { id: 'b', title: 'B', prompt: 'p' }] });
  it('locks one step to a chosen agent, model and effort, and Auto unlocks it', () => {
    const t = setPlanNodeChoice(plan, 'a', { kind: 'agent-cli', model: 'gemini-4-neon', effort: 'low' })!;
    expect(JSON.parse(t).nodes[0].agent).toEqual({ kind: 'agent-cli', model: 'gemini-4-neon', effort: 'low', locked: true });
    expect(JSON.parse(setPlanNodeChoice(t, 'a', null)!).nodes[0].agent).toBeUndefined();
    expect(setPlanNodeChoice(plan, 'zz', null)).toBeNull();
    expect(setPlanNodeChoice('{', 'a', null)).toBeNull();
  });
  it('puts every step on one choice', () => {
    const t = JSON.parse(setAllNodesChoice(plan, { kind: 'claude-code', model: 'claude-opus-5-5', effort: 'max' })!);
    expect(t.nodes.map((n: { agent: { model: string } }) => n.agent.model)).toEqual(['claude-opus-5-5', 'claude-opus-5-5']);
  });
  it('keeps the effort the new model takes, else the closest lower one', () => {
    const m = { id: 'x', label: 'x', efforts: ['low', 'high'] };
    expect(fitEffort(m, 'high')).toBe('high');
    expect(fitEffort(m, 'xhigh')).toBe('high');
    expect(fitEffort(m, 'medium')).toBe('low');
    expect(fitEffort({ ...m, efforts: [] }, 'high')).toBeUndefined();
    expect(fitEffort(undefined, 'high')).toBeUndefined();
  });
  it('names the plan and where the model list came from', () => {
    expect(planLabel({ plan: 'max', source: 'built-in', models: [] })).toBe("Max plan · Orbyte's model list");
    expect(planLabel({ plan: null, source: 'cli', models: [{ id: 'a', label: 'a', efforts: [] }] })).toBe('1 model listed for your account');
  });
});

describe('after each step: checks, second opinion, parallel', () => {
  const two = JSON.stringify({ title: 't', nodes: [{ id: 'a', title: 'a', prompt: 'p', ownedPaths: ['src/a'] }, { id: 'b', title: 'b', prompt: 'p', ownedPaths: ['src/b'] }] });
  it('reads and writes the plan settings, leaving defaults out', () => {
    expect(planAfterStep(two)).toEqual({ checks: [], fixAttempts: 2, review: false, concurrency: 2, parallelReady: true });
    let t = setAfterStep(two, { checks: ['test', 'typecheck'] })!;
    expect(JSON.parse(t).checks).toEqual(['typecheck', 'test']);
    t = setAfterStep(t, { fixAttempts: 3, review: true, concurrency: 3 })!;
    expect(planAfterStep(t)).toMatchObject({ checks: ['typecheck', 'test'], fixAttempts: 3, review: true, concurrency: 3 });
    t = setAfterStep(t, { checks: [], fixAttempts: 2, review: false })!;
    const p = JSON.parse(t);
    expect('checks' in p || 'fixAttempts' in p || 'review' in p).toBe(false);
    const unowned = JSON.stringify({ title: 't', nodes: [{ id: 'a', title: 'a', prompt: 'p' }, { id: 'b', title: 'b', prompt: 'p', ownedPaths: ['x'] }] });
    expect(planAfterStep(unowned)!.parallelReady).toBe(false);
    expect(planAfterStep('not json')).toBeNull();
  });

  it('the panel turns checks and the second opinion on in the plan', async () => {
    mount([]);
    fireEvent.change(screen.getByLabelText('Mission plan (JSON)'), { target: { value: two } });
    fireEvent.click(await screen.findByLabelText('Run Tests after each step'));
    const plan = () => JSON.parse((screen.getByLabelText('Mission plan (JSON)') as HTMLTextAreaElement).value);
    expect(plan().checks).toEqual(['test']);
    fireEvent.change(screen.getByLabelText('Fix attempts'), { target: { value: '1' } });
    expect(plan().fixAttempts).toBe(1);
    const review = screen.getByLabelText('Second opinion on each step') as HTMLInputElement;
    await waitFor(() => expect(review.disabled).toBe(false));
    fireEvent.click(review);
    expect(plan().review).toBe(true);
    fireEvent.change(screen.getByLabelText('Steps at once'), { target: { value: '3' } });
    expect(plan().concurrency).toBe(3);
    expect(screen.getByTestId('mission-after').textContent).toContain('run side by side');
  });

  it('shows each step\'s checks, fixes and review', async () => {
    mount([
      {
        missionId: 'm1',
        running: false,
        nodes: {
          api: { state: 'done', attempts: 1, changed: ['src/a.ts'], verify: { checks: [{ id: 'typecheck', state: 'passed' }, { id: 'test', state: 'failed' }], verdict: 'failed', fixes: 2, review: { by: 'agent-cli', verdict: 'changes', notes: '- src/a.ts: applied twice' } } },
          ui: { state: 'running', attempts: 1, changed: [], verify: { phase: 'fixing', checks: [], fixes: 1 } },
        },
      },
    ]);
    const api = await screen.findByTestId('verify-api');
    expect(api.textContent).toContain('Checks: Typecheck passed, Tests failed.');
    expect(api.textContent).toContain('2 fixes.');
    expect(api.textContent).toContain('Review by Antigravity found issues; sent back once.');
    expect(api.textContent).toContain('applied twice');
    expect(screen.getByTestId('verify-ui').textContent).toContain('Fixing (attempt 1)');
  });
});
