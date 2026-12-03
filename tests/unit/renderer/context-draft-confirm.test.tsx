// @vitest-environment jsdom
// OUC-3: "Draft update with model" shows the cost note first and only calls context:draftRun after the user says yes.
// Declining must send nothing. The bridge is a fake; every call the panel does not need is a harmless failure.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OrbyteBridge } from '../../../src/shared/ipc/api';
import { ApiContext } from '../../../src/renderer/src/project-api';
import { ContextPanel } from '../../../src/renderer/src/ContextPanel';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const NOTE = 'This sends one turn to Claude Code and uses your subscription quota.';
const fail = () => Promise.resolve({ ok: false as const, code: 'INTERNAL', message: 'n/a' });
const ok = <T,>(data: T) => Promise.resolve({ ok: true as const, data });

function mount(draftRun = vi.fn(() => ok({}))) {
  const context = {
    status: () => ok({ mode: 'on', projectId: 'p', message: null, files: [], pending: 0 }),
    draftInfo: vi.fn(() => ok({ note: NOTE })),
    draftRun,
  };
  const ctxProxy = new Proxy(context, { get: (t, k: string) => (k in t ? (t as Record<string, unknown>)[k] : fail) });
  const providers = { list: () => ok([{ id: 'cc', kind: 'claude-code', label: 'Claude Code', enabled: true, billing: 'subscription' }]) };
  render(
    <ApiContext.Provider value={{ context: ctxProxy, providers } as unknown as OrbyteBridge}>
      <ContextPanel />
    </ApiContext.Provider>,
  );
  return { context, draftRun };
}
const click = async () => {
  const btn = await screen.findByRole('button', { name: 'Draft update with model' });
  await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
  await act(async () => fireEvent.click(btn));
};

describe('OUC-3 cost confirm before a manual draft', () => {
  it('shows the cost note and does not start the draft when the user declines', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const { context, draftRun } = mount();
    await click();
    await waitFor(() => expect(context.draftInfo).toHaveBeenCalledWith({ providerId: 'cc' }));
    expect(confirm).toHaveBeenCalledWith(`${NOTE} Continue?`);
    expect(draftRun).not.toHaveBeenCalled();
  });

  it('runs the draft only after the user confirms, and the request carries confirm: true', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const { draftRun } = mount();
    await click();
    await waitFor(() => expect(draftRun).toHaveBeenCalledTimes(1));
    expect(draftRun).toHaveBeenCalledWith({ providerId: 'cc', confirm: true });
    expect(confirm.mock.invocationCallOrder[0]!).toBeLessThan(draftRun.mock.invocationCallOrder[0]!);
  });
});
