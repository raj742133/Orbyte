// @vitest-environment jsdom
// TodoPanel: reads TODO.md, and every change re-reads the file and writes back with the hash it just read (so an outside
// edit is merged, never overwritten). The bridge is a small in-memory fake of the workspace read/write.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OrbyteBridge } from '../../../src/shared/ipc/api';
import { ApiContext } from '../../../src/renderer/src/project-api';
import { TodoPanel } from '../../../src/renderer/src/TodoPanel';

afterEach(cleanup);

const store = (root: string | null) => ((sel: (s: unknown) => unknown) => sel({ info: root ? { name: 'p', root } : null })) as never;

function mount(initial: string | null, root: string | null = '/proj') {
  let content = initial;
  let n = 0;
  const read = vi.fn(() => Promise.resolve(content === null ? { ok: false as const, code: 'NOT_FOUND', message: 'nf' } : { ok: true as const, data: { path: 'TODO.md', content, encoding: 'utf8', eol: 'lf', hash: `h${n}`, size: content.length } }));
  const write = vi.fn((a: { content: string }) => {
    content = a.content;
    n++;
    return Promise.resolve({ ok: true as const, data: { hash: `h${n}`, size: a.content.length } });
  });
  const events = { on: vi.fn(() => () => undefined) };
  render(
    <ApiContext.Provider value={{ workspace: { read, write }, events } as unknown as OrbyteBridge}>
      <TodoPanel useWs={store(root)} />
    </ApiContext.Provider>,
  );
  return { read, write, get content() { return content; } };
}

describe('TodoPanel', () => {
  it('asks for a folder when none is open', () => {
    const m = mount(null, null);
    expect(screen.getByText(/Open a folder to keep a to-do list/)).toBeTruthy();
    expect(m.read).not.toHaveBeenCalled();
  });

  it('lists open and completed items', async () => {
    mount('# To-do\n\n- [ ] Buy milk\n- [x] Email Sam\n');
    expect(await screen.findByText('Buy milk')).toBeTruthy();
    expect(screen.getByText('Email Sam')).toBeTruthy();
    expect(screen.getByText(/1 open · 1 done/)).toBeTruthy();
  });

  it('creates TODO.md on the first add, create-only', async () => {
    const m = mount(null);
    const input = await screen.findByLabelText('Add a to-do');
    fireEvent.change(input, { target: { value: 'Call mom' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(m.write).toHaveBeenCalledTimes(1));
    expect(m.write).toHaveBeenLastCalledWith({ path: 'TODO.md', content: '# To-do\n\n- [ ] Call mom\n', expectedHash: null });
    expect(await screen.findByText('Call mom')).toBeTruthy();
  });

  it('finishes and deletes using the hash it just read, keeping other lines of the file', async () => {
    const m = mount('# Plan\n\nIntro\n\n- [ ] one\n- [ ] two\n');
    fireEvent.click(await screen.findByLabelText('Finish one'));
    await waitFor(() => expect(m.write).toHaveBeenCalledTimes(1));
    expect(m.write).toHaveBeenLastCalledWith({ path: 'TODO.md', content: '# Plan\n\nIntro\n\n- [x] one\n- [ ] two\n', expectedHash: 'h0' });
    fireEvent.click(await screen.findByLabelText('Delete two'));
    await waitFor(() => expect(m.write).toHaveBeenCalledTimes(2));
    expect(m.content).toBe('# Plan\n\nIntro\n\n- [x] one\n');
  });

  it('shows the error and reloads when the file changed while saving', async () => {
    const m = mount('- [ ] one\n');
    m.write.mockResolvedValueOnce({ ok: false as never, code: 'CONFLICT', message: 'x' } as never);
    fireEvent.click(await screen.findByLabelText('Finish one'));
    expect(await screen.findByText(/changed while saving/)).toBeTruthy();
  });
});
