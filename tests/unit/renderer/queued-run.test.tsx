// @vitest-environment jsdom
// "Run later": time helpers, the queue kept across reloads, firing once when due, and the reset time used only when
// Orbyte already reads it (Antigravity always; Claude only with the usage meter on).
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fromTimeInput, loadQueued, nextReset, QueueRunButton, saveQueued, toTimeInput, useQueuedRun } from '../../../src/renderer/src/QueuedRun';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
  delete (globalThis as { orbyte?: unknown }).orbyte;
});

describe('time helpers', () => {
  it('picks today if the time is still ahead, else tomorrow', () => {
    const now = new Date(2026, 11, 17, 12, 0).getTime();
    expect(fromTimeInput('13:31', now)).toBe(new Date(2026, 11, 17, 13, 31).getTime());
    expect(fromTimeInput('09:00', now)).toBe(new Date(2026, 11, 18, 9, 0).getTime());
    expect(fromTimeInput('nope', now)).toBeNull();
    expect(toTimeInput(new Date(2026, 11, 17, 7, 5).getTime())).toBe('07:05');
  });
});

describe('the reset time', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));
  it('comes from agy usage for Antigravity, and from Claude only when the usage meter is on', async () => {
    vi.setSystemTime(new Date(2026, 11, 17, 12, 0));
    const reset = Math.floor(new Date(2026, 11, 17, 13, 30).getTime() / 1000);
    const agy = vi.fn(() => Promise.resolve({ ok: true, data: { fiveHour: { resetsAt: reset } } }));
    const claude = vi.fn(() => Promise.resolve({ ok: true, data: { fiveHour: { resetsAt: reset } } }));
    (globalThis as { orbyte?: unknown }).orbyte = { usage: { agy, claude } };
    expect(await nextReset('agent-cli')).toBe(reset * 1000 + 60_000);
    expect(await nextReset('claude-code')).toBeNull();
    expect(claude).not.toHaveBeenCalled();
    localStorage.setItem('orbyte:usage-panel', '1');
    expect(await nextReset('claude-code')).toBe(reset * 1000 + 60_000);
    expect(await nextReset(undefined)).toBeNull();
  });
});

function Harness({ run }: { run: (t: string) => void }) {
  const q = useQueuedRun('chat:p1', run);
  return (
    <div>
      <span data-testid="state">{q.queued ? q.queued.text : 'none'}</span>
      <button type="button" onClick={() => q.queue(Date.now() + 20_000, 'hello')}>queue</button>
      <button type="button" onClick={q.cancel}>cancel</button>
    </div>
  );
}

describe('the queue', () => {
  it('survives a reload and runs once when due', async () => {
    vi.useFakeTimers();
    const run = vi.fn();
    const { unmount } = render(<Harness run={run} />);
    fireEvent.click(screen.getByText('queue'));
    expect(loadQueued('chat:p1')?.text).toBe('hello');
    unmount();
    render(<Harness run={run} />);
    expect(screen.getByTestId('state').textContent).toBe('hello');
    await act(async () => {
      vi.advanceTimersByTime(31_000);
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith('hello');
    expect(loadQueued('chat:p1')).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(run).toHaveBeenCalledTimes(1);
  });
  it('cancel removes it', () => {
    const run = vi.fn();
    render(<Harness run={run} />);
    fireEvent.click(screen.getByText('queue'));
    fireEvent.click(screen.getByText('cancel'));
    expect(loadQueued('chat:p1')).toBeNull();
    saveQueued('chat:p1', null);
    expect(run).not.toHaveBeenCalled();
  });
});

describe('the button', () => {
  it('prefills the reset time when known and queues it', async () => {
    const reset = Math.floor((Date.now() + 3_600_000) / 1000);
    (globalThis as { orbyte?: unknown }).orbyte = { usage: { agy: () => Promise.resolve({ ok: true, data: { fiveHour: { resetsAt: reset } } }) } };
    const onQueue = vi.fn();
    render(<QueueRunButton kind="agent-cli" what="Run" onQueue={onQueue} />);
    fireEvent.click(screen.getByRole('button', { name: 'Run later' }));
    await waitFor(() => expect(screen.getByText(/That is when your 5-hour limit resets/)).toBeTruthy());
    expect((screen.getByLabelText('Time') as HTMLInputElement).value).toBe(toTimeInput(reset * 1000 + 60_000));
    fireEvent.click(screen.getByRole('button', { name: 'Queue it' }));
    expect(onQueue).toHaveBeenCalledTimes(1);
  });
  it('asks for a time when the reset is unknown', async () => {
    render(<QueueRunButton kind="claude-code" what="Run" onQueue={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Run later' }));
    await waitFor(() => expect(screen.getByText(/Reset time unknown/)).toBeTruthy());
    expect((screen.getByRole('button', { name: 'Queue it' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
