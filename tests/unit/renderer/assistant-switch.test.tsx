// @vitest-environment jsdom
// Assistant agent switch (Claude Code | Antigravity), per-chat auto-route opt-in, and "Retry on Claude Code" after a
// failed Antigravity turn. The IPC bridge is faked; main-side routing is covered by the integration tests.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrbyteBridge } from '../../../src/shared/ipc/api';
import type { AgentEvent, TaskRun } from '../../../src/shared/schemas/agent';
import { AssistantPane } from '../../../src/renderer/src/AssistantPane';

const ok = <T,>(data: T) => Promise.resolve({ ok: true as const, data });
const CLAUDE_ID = '3f2b8c0e-0000-4000-8000-0000000000c1';
const AGY_ID = '3f2b8c0e-0000-4000-8000-0000000000a1';
const prov = (id: string, kind: string, label: string, target: string) => ({ id, label, kind, target, secretRefId: null, billing: 'quota', privacy: 'hosted-private', latencyMs: 'unknown', enabled: true, capabilities: {}, quotaNotice: null, createdAt: 1 });
const PROVIDERS = [prov(CLAUDE_ID, 'claude-code', 'Claude CLI (signed in)', '{"command":"claude"}'), prov(AGY_ID, 'agent-cli', 'Antigravity CLI (signed in)', '{"command":"agy","mode":"login"}')];

const TASK = 'task-failed-agy';
const failedTask: TaskRun = { id: TASK, workspaceId: 'w1', mode: 'approval-first', status: 'failed', title: 'Style it', createdAt: 1, updatedAt: 2 };
const e = (id: string, type: string, payload: unknown, summary = ''): AgentEvent => ({ id, schemaVersion: 1, taskId: TASK, agentId: 'a', timestamp: 1, type, summary, redactedPayloadJson: JSON.stringify(payload) });
const failedEvents = [
  e('1', 'task.created', { prompt: 'restyle @src/renderer/App.tsx' }),
  e('2', 'route.decided', { kind: 'agent-cli', reason: 'matched src/renderer/App.tsx', model: 'gemini-4-hydrogen', effort: 'high' }),
  e('3', 'provider.run', { kind: 'agent-cli', status: 'failed' }, 'Antigravity CLI run failed in 1.0s'),
  e('4', 'error', {}, 'The Antigravity CLI did not return a result'),
];

function fakeApi(tasks: TaskRun[] = []) {
  const mocks = {
    approvals: { pending: vi.fn(() => ok([])), decide: vi.fn() },
    tasks: {
      list: vi.fn(() => ok(tasks)),
      run: vi.fn(() => ok({ id: 'new-task' })),
      export: vi.fn(() => ok({ schemaVersion: 1, task: failedTask, events: failedEvents, artifacts: [] })),
      cancel: vi.fn(),
      undo: vi.fn(),
      delete: vi.fn(),
      rename: vi.fn(),
    },
    providers: { list: vi.fn(() => ok(PROVIDERS)), add: vi.fn() },
    events: { on: vi.fn(() => () => undefined) },
  };
  return { api: mocks as unknown as Pick<OrbyteBridge, 'tasks' | 'approvals' | 'providers' | 'events'>, mocks };
}

beforeEach(() => {
  localStorage.clear();
  window.matchMedia = vi.fn().mockImplementation(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })) as unknown as typeof window.matchMedia;
});
afterEach(cleanup);

describe('agent switch and auto-route', () => {
  it('switches agents with one click and sends the chosen provider', async () => {
    const { api, mocks } = fakeApi();
    render(<AssistantPane api={api} context={{ project: 'C:\\proj' }} />);
    const claude = await screen.findByRole('radio', { name: 'Claude Code' });
    await waitFor(() => expect(claude.getAttribute('aria-checked')).toBe('true'));
    await act(async () => fireEvent.click(screen.getByRole('radio', { name: 'Antigravity' })));
    expect(screen.getByRole('radio', { name: 'Antigravity' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.change(screen.getByLabelText('Task'), { target: { value: 'hello' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Run' })));
    expect(mocks.tasks.run).toHaveBeenCalledWith(expect.objectContaining({ providerId: AGY_ID }));
    expect((mocks.tasks.run.mock.calls as unknown as unknown[][])[0]![0]).not.toHaveProperty('autoRoute');
  });

  it('auto-route (off by default) sends the Antigravity provider and effort; a manual switch turns it off', async () => {
    const { api, mocks } = fakeApi();
    render(<AssistantPane api={api} context={{ project: 'C:\\proj' }} />);
    const chip = await screen.findByRole('button', { name: /Auto/ });
    await waitFor(() => expect((chip as HTMLButtonElement).disabled).toBe(false));
    expect(chip.getAttribute('aria-pressed')).toBe('false');
    await act(async () => fireEvent.click(chip));
    expect(chip.getAttribute('aria-pressed')).toBe('true');
    fireEvent.change(screen.getByLabelText('Auto-route effort'), { target: { value: 'xhigh' } });
    fireEvent.change(screen.getByLabelText('Task'), { target: { value: 'restyle the header' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Run' })));
    expect(mocks.tasks.run).toHaveBeenCalledWith(expect.objectContaining({ providerId: CLAUDE_ID, autoRoute: { frontendProviderId: AGY_ID, model: 'gemini-4-hydrogen', effort: 'xhigh' } }));
  });

  it('a manual switch while auto is on turns auto off for the chat', async () => {
    const { api } = fakeApi();
    render(<AssistantPane api={api} context={{ project: 'C:\\proj' }} />);
    const chip = await screen.findByRole('button', { name: /Auto/ });
    await waitFor(() => expect((chip as HTMLButtonElement).disabled).toBe(false));
    await act(async () => fireEvent.click(chip));
    await act(async () => fireEvent.click(screen.getByRole('radio', { name: 'Antigravity' })));
    expect(chip.getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByText(/Auto-route is off for this chat: you chose Antigravity/)).toBeTruthy();
  });

  it('a failed Antigravity turn shows its route and a Retry on Claude Code button that runs only on click', async () => {
    const { api, mocks } = fakeApi([failedTask]);
    render(<AssistantPane api={api} context={{ project: 'C:\\proj' }} />);
    const item = await waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>('.hist-flat .side-item');
      if (!el) throw new Error('chat list not loaded');
      return el;
    });
    await act(async () => fireEvent.click(item));
    const retry = await screen.findByRole('button', { name: /Retry on Claude Code/ });
    expect(screen.getByText('Auto-routed — matched src/renderer/App.tsx')).toBeTruthy();
    expect(screen.getByText('Hydrogen high')).toBeTruthy();
    expect(mocks.tasks.run).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(retry));
    expect(mocks.tasks.run).toHaveBeenCalledWith({ providerId: CLAUDE_ID, prompt: 'restyle @src/renderer/App.tsx', taskId: TASK });
  });
});
