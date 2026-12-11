// @vitest-environment jsdom
// Missions routing UI (D): plan-JSON helpers, the per-step route preview with logo/model/effort/why and override, and the
// "Retry on Claude Code" prompt for a step paused after an Antigravity failure. The bridge is faked; main is covered by
// tests/integration/mission-routing.test.ts.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MissionPanel } from '../../../src/renderer/src/MissionPanel';
import { ApiContext } from '../../../src/renderer/src/project-api';
import { planRouting, routeModelLabel, setPlanNodeAgent, setPlanRouting } from '../../../src/renderer/src/mission-routing';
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

function mount(missions: unknown[]) {
  const setNodeAgent = vi.fn(() => ok({ missionId: 'm1', running: true, nodes: {} }));
  const api = {
    missions: {
      list: vi.fn(() => ok(missions)),
      route: vi.fn(() => ok({ nodes: { ui: { kind: 'agent-cli', model: 'gemini-4-hydrogen', effort: 'high', reason: 'matched src/renderer/a.tsx', matched: ['src/renderer/a.tsx'], source: 'by-area' } } })),
      setNodeAgent,
      check: vi.fn(),
      start: vi.fn(),
      cancel: vi.fn(() => ok({ cancelled: true })),
    },
    approvals: { pending: vi.fn(() => ok([])), decide: vi.fn() },
    providers: { list: vi.fn(() => ok([{ id: CLAUDE, kind: 'claude-code', enabled: true }, { id: AGY, kind: 'agent-cli', enabled: true }])) },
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
    expect(list.textContent).toContain('Hydrogen high');
    expect(list.textContent).toContain('Why: matched src/renderer/a.tsx');
    expect(screen.getAllByRole('img', { name: 'Antigravity' }).length).toBeGreaterThan(0);
    // Locking a step to Claude Code rewrites the plan JSON.
    fireEvent.change(screen.getByLabelText('Mission plan (JSON)'), { target: { value: PLAN } });
    fireEvent.change(screen.getByLabelText('Agent for ui'), { target: { value: 'claude-code' } });
    expect(JSON.parse((screen.getByLabelText('Mission plan (JSON)') as HTMLTextAreaElement).value).nodes[0].agent).toEqual({ kind: 'claude-code', locked: true });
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
});
