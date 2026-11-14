// @vitest-environment jsdom
// U7: in-app confirm dialog and toasts.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfirmHost, confirmDialog } from '../../../src/renderer/src/ConfirmDialog';
import { ToastHost, toast } from '../../../src/renderer/src/Toast';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('ConfirmDialog', () => {
  it('resolves true on the confirm button and false on Cancel', async () => {
    render(<ConfirmHost />);
    let p!: Promise<boolean>;
    act(() => void (p = confirmDialog('Delete it?', 'Delete')));
    expect(screen.getByRole('alertdialog').textContent).toContain('Delete it?');
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await p).toBe(true);
    expect(screen.queryByRole('alertdialog')).toBeNull();

    act(() => void (p = confirmDialog('Again?')));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await p).toBe(false);
  });

  it('Escape cancels and focus returns to the opener', async () => {
    render(
      <>
        <button>opener</button>
        <ConfirmHost />
      </>,
    );
    const opener = screen.getByRole('button', { name: 'opener' });
    opener.focus();
    let p!: Promise<boolean>;
    act(() => void (p = confirmDialog('Sure?')));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(await p).toBe(false);
    expect(document.activeElement).toBe(opener);
  });
});

describe('Toast', () => {
  it('shows at most 3, uses alert for errors, and auto-dismisses', () => {
    vi.useFakeTimers();
    render(<ToastHost />);
    act(() => {
      toast('one');
      toast('two');
      toast('three');
      toast('boom', 'error');
    });
    expect(screen.queryByText('one')).toBeNull();
    expect(screen.getAllByRole('status')).toHaveLength(2);
    expect(screen.getByRole('alert').textContent).toContain('boom');
    act(() => void vi.advanceTimersByTime(5100));
    act(() => void vi.advanceTimersByTime(200));
    expect(screen.queryByText('boom')).toBeNull();
  });
});
