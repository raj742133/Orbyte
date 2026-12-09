// @vitest-environment jsdom
// Review in editor (A): the read-only diff's header decides through approvals:decide; unchecking a change sends `keep`.
// Monaco is replaced by a stub (no canvas/workers in jsdom); the real diff editor is exercised in the e2e.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/renderer/src/monaco', () => {
  const editor = { createDecorationsCollection: () => ({ clear: () => undefined }), revealLineInCenter: vi.fn(), setPosition: vi.fn() };
  return {
    editor: {
      createDiffEditor: vi.fn(() => ({ setModel: vi.fn(), dispose: vi.fn(), getModifiedEditor: () => editor })),
      createModel: vi.fn(() => ({ dispose: vi.fn() })),
    },
    Uri: { from: (x: unknown) => x },
    Range: class {},
  };
});

import { ProposedDiff } from '../../../src/renderer/src/ProposedDiff';
import { ApiContext } from '../../../src/renderer/src/project-api';
import type { OrbyteBridge } from '../../../src/shared/ipc/api';

const ok = <T,>(data: T) => Promise.resolve({ ok: true as const, data });
const TASK = '3f2b8c0e-0000-4000-8000-000000000001';
const PATCH = '3f2b8c0e-0000-4000-8000-000000000002';
const DIFF = ['--- a/f.txt', '+++ b/f.txt', ' a', '-b', '+B', ' c', ' d', '-e', '+E', ' f'].join('\n');

function mount(preview: () => Promise<unknown>) {
  const decide = vi.fn(() => ok(null));
  const api = { approvals: { preview: vi.fn(preview), decide } } as unknown as OrbyteBridge;
  const onClose = vi.fn();
  render(
    <ApiContext.Provider value={api}>
      <ProposedDiff review={{ projectId: 'default', taskId: TASK, patchId: PATCH, path: 'f.txt' }} language="plaintext" theme="orbyte-dark" onClose={onClose} />
    </ApiContext.Provider>,
  );
  return { decide, onClose };
}

afterEach(cleanup);

describe('ProposedDiff', () => {
  it('lists each change with its lines and approves all of them', async () => {
    const { decide, onClose } = mount(() => ok({ path: 'f.txt', base: 'a\nb\nc\nd\ne\nf', proposed: 'a\nB\nc\nd\nE\nf', diff: DIFF }));
    await screen.findByLabelText('Keep change 2');
    expect(screen.getByText('L2')).toBeTruthy();
    expect(screen.getByText('L5')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Approve/ }));
    await waitFor(() => expect(decide).toHaveBeenCalledWith({ taskId: TASK, patchId: PATCH, decision: 'approve' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('an unchecked change is skipped: approve sends keep with the remaining block', async () => {
    const { decide } = mount(() => ok({ path: 'f.txt', base: 'a\nb\nc\nd\ne\nf', proposed: 'a\nB\nc\nd\nE\nf', diff: DIFF }));
    fireEvent.click(await screen.findByLabelText('Keep change 1'));
    fireEvent.click(screen.getByRole('button', { name: 'Approve 1 of 2' }));
    await waitFor(() => expect(decide).toHaveBeenCalledWith({ taskId: TASK, patchId: PATCH, decision: 'approve', keep: [1] }));
  });

  it('reject sends a reject decision', async () => {
    const { decide } = mount(() => ok({ path: 'f.txt', base: 'a', proposed: 'b', diff: DIFF }));
    await screen.findByLabelText('Keep change 1');
    fireEvent.click(screen.getByRole('button', { name: /Reject/ }));
    await waitFor(() => expect(decide).toHaveBeenCalledWith({ taskId: TASK, patchId: PATCH, decision: 'reject' }));
  });

  it('a patch that is no longer waiting shows a note and cannot be decided', async () => {
    const { decide } = mount(() => Promise.resolve({ ok: false, code: 'NOT_FOUND', message: 'x' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/no longer waiting/);
    const approve = screen.getByRole('button', { name: /^Approve/ }) as HTMLButtonElement;
    expect(approve.disabled || approve.getAttribute('aria-disabled') === 'true').toBe(true);
    fireEvent.click(approve);
    expect(decide).not.toHaveBeenCalled();
  });

  it('a Claude Code (terminal) proposal loads and decides through the IDE bridge channels', async () => {
    const preview = vi.fn(() => ok({ path: 'f.txt', base: 'a\nb\nc\nd\ne\nf', proposed: 'a\nB\nc\nd\nE\nf', diff: DIFF }));
    const diffDecide = vi.fn(() => ok(null));
    const approvals = { preview: vi.fn(), decide: vi.fn() };
    const api = { approvals, ide: { diffPreview: preview, diffDecide } } as unknown as OrbyteBridge;
    render(
      <ApiContext.Provider value={api}>
        <ProposedDiff review={{ projectId: 'default', taskId: '', patchId: PATCH, path: 'f.txt', source: 'ide' }} language="plaintext" theme="orbyte-dark" onClose={() => undefined} />
      </ApiContext.Provider>,
    );
    expect((await screen.findByTestId('ide-diff-source')).textContent).toBe('Claude Code (terminal)');
    expect(preview).toHaveBeenCalledWith({ id: PATCH });
    fireEvent.click(screen.getByLabelText('Keep change 2'));
    fireEvent.click(screen.getByRole('button', { name: 'Accept 1 of 2' }));
    await waitFor(() => expect(diffDecide).toHaveBeenCalledWith({ id: PATCH, decision: 'accept', keep: [0] }));
    fireEvent.click(screen.getByRole('button', { name: /Reject/ }));
    await waitFor(() => expect(diffDecide).toHaveBeenCalledWith({ id: PATCH, decision: 'reject' }));
    expect(approvals.preview).not.toHaveBeenCalled();
    expect(approvals.decide).not.toHaveBeenCalled();
  });
});
