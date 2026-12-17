// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dueForCheck, UpdateBadge } from '../../../src/renderer/src/update-badge';

describe('dueForCheck', () => {
  const now = 1_800_000_000_000;
  it('checks when there was no check', () => expect(dueForCheck(null, now)).toBe(true));
  it('waits a day between checks', () => {
    expect(dueForCheck(String(now - 60_000), now)).toBe(false);
    expect(dueForCheck(String(now - 25 * 3600_000), now)).toBe(true);
  });
  it('checks again when the stored time is garbage or in the future', () => {
    expect(dueForCheck('x', now)).toBe(true);
    expect(dueForCheck(String(now + 3600_000), now)).toBe(true);
  });
});

describe('UpdateBadge', () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.useRealTimers();
    delete (window as { orbyte?: unknown }).orbyte;
  });
  const setup = () => {
    const checkUpdate = vi.fn(() => Promise.resolve({ ok: true, data: { current: '0.1.7', latest: '0.1.8', newer: true, url: null, note: null } }));
    const prepareUpdate = vi.fn(() => Promise.resolve({ ok: true, data: { ready: true, version: '0.1.8', note: 'ok' } }));
    (window as { orbyte?: unknown }).orbyte = { app: { checkUpdate, prepareUpdate } };
    return { checkUpdate, prepareUpdate };
  };
  it('downloads in the background only when that setting is on', async () => {
    vi.useFakeTimers();
    const { prepareUpdate } = setup();
    render(<UpdateBadge enabled download />);
    await act(async () => {
      vi.advanceTimersByTime(8000);
    });
    vi.useRealTimers();
    await waitFor(() => expect(screen.getByRole('button').textContent).toBe('Update 0.1.8 ready'));
    expect(prepareUpdate).toHaveBeenCalledTimes(1);
  });
  it('only shows the badge when background download is off', async () => {
    vi.useFakeTimers();
    const { prepareUpdate } = setup();
    render(<UpdateBadge enabled />);
    await act(async () => {
      vi.advanceTimersByTime(8000);
    });
    vi.useRealTimers();
    await waitFor(() => expect(screen.getByRole('button').textContent).toBe('Update 0.1.8'));
    expect(prepareUpdate).not.toHaveBeenCalled();
  });
});
