// @vitest-environment jsdom
// ProofPanel: a stored result is shown on open (marked as stored, never as a fresh run), a new run adds to the list,
// and a failed history load leaves the panel usable. The bridge is a small fake.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OrbyteBridge } from '../../../src/shared/ipc/api';
import type { ProofResult } from '../../../src/shared/schemas/proof';
import { ApiContext } from '../../../src/renderer/src/project-api';
import { ProofPanel } from '../../../src/renderer/src/ProofPanel';

afterEach(cleanup);

const run = (startedAt: number, verdict: ProofResult['verdict']): ProofResult => ({
  revision: 'abcdef1234',
  dirty: false,
  startedAt,
  checks: [{ id: 'lint', state: verdict === 'passed' ? 'passed' : 'failed', command: 'npm run lint', exitCode: verdict === 'passed' ? 0 : 1, durationMs: 1200, revision: 'abcdef1234', evidence: '' }],
  counts: { passed: verdict === 'passed' ? 1 : 0, failed: verdict === 'passed' ? 0 : 1, skipped: 0, unverified: 0 },
  verdict,
});

function mount(history: Array<() => Promise<unknown>>, runResult?: ProofResult) {
  const hist = vi.fn();
  history.forEach((h) => hist.mockImplementationOnce(h));
  const proof = { history: hist, run: vi.fn(() => Promise.resolve({ ok: true as const, data: runResult })) };
  render(
    <ApiContext.Provider value={{ proof } as unknown as OrbyteBridge}>
      <ProofPanel />
    </ApiContext.Provider>,
  );
  return proof;
}
const ok = <T,>(data: T) => () => Promise.resolve({ ok: true as const, data });

describe('ProofPanel history', () => {
  it('shows "not run yet" when nothing is stored', async () => {
    const proof = mount([ok([])]);
    await waitFor(() => expect(proof.history).toHaveBeenCalledWith({ limit: 10 }));
    expect(screen.getByText(/Not run yet/)).toBeTruthy();
    expect(screen.queryByTestId('proof-from-history')).toBeNull();
  });

  it('shows the most recent stored run and says it is stored', async () => {
    mount([ok([run(2_000_000, 'failed'), run(1_000_000, 'passed')])]);
    expect((await screen.findByTestId('proof-from-history')).textContent).toContain('Stored result');
    expect(screen.getByTestId('proof-verdict').textContent).toContain('Some checks failed');
    expect(screen.getByRole('group', { name: 'Earlier runs' })).toBeTruthy();
  });

  it('lets the user open an earlier run', async () => {
    mount([ok([run(2_000_000, 'failed'), run(1_000_000, 'passed')])]);
    await screen.findByTestId('proof-from-history');
    const chips = screen.getByRole('group', { name: 'Earlier runs' }).querySelectorAll('button');
    expect(chips).toHaveLength(2);
    fireEvent.click(chips[1]!);
    expect(screen.getByTestId('proof-verdict').textContent).toContain('All checks passed');
  });

  it('a fresh run replaces the stored view, is not marked stored, and reloads the list', async () => {
    const fresh = run(3_000_000, 'passed');
    const proof = mount([ok([run(1_000_000, 'failed')]), ok([fresh, run(1_000_000, 'failed')])], fresh);
    await screen.findByTestId('proof-from-history');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Run checks/ })));
    await waitFor(() => expect(screen.queryByTestId('proof-from-history')).toBeNull());
    expect(screen.getByTestId('proof-verdict').textContent).toContain('All checks passed');
    expect(proof.history).toHaveBeenCalledTimes(2);
  });

  it('stays usable when the history cannot be loaded', async () => {
    const proof = mount([() => Promise.resolve({ ok: false as const, code: 'INTERNAL', message: 'db' })]);
    await waitFor(() => expect(proof.history).toHaveBeenCalled());
    expect(screen.getByText(/Not run yet/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Run checks/ })).toBeTruthy();
  });
});
