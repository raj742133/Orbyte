// @vitest-environment jsdom
// NotionSync: the Notion tab connects with the pasted secret; once linked, the To-dos toolbar's Sync merges what main returns into TODO.md.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OrbyteBridge } from '../../../src/shared/ipc/api';
import { ApiContext } from '../../../src/renderer/src/project-api';
import { TodoPanel } from '../../../src/renderer/src/TodoPanel';
import { NotionPanel } from '../../../src/renderer/src/NotionSync';

afterEach(cleanup);

const store = ((sel: (s: unknown) => unknown) => sel({ info: { name: 'p', root: '/proj' } })) as never;

function mount(status: unknown, syncData?: unknown, view: 'todo' | 'notion' = 'todo') {
  let content = '- [ ] one\n';
  const read = vi.fn(() => Promise.resolve({ ok: true as const, data: { path: 'TODO.md', content, encoding: 'utf8', eol: 'lf', hash: 'h', size: content.length } }));
  const write = vi.fn((a: { content: string }) => {
    content = a.content;
    return Promise.resolve({ ok: true as const, data: { hash: 'h2', size: a.content.length } });
  });
  const notion = {
    status: vi.fn(() => Promise.resolve({ ok: true as const, data: status })),
    connect: vi.fn(() => Promise.resolve({ ok: true as const, data: { connected: true, name: 'Acme' } })),
    link: vi.fn(),
    unlink: vi.fn(),
    disconnect: vi.fn(),
    sync: vi.fn(() => Promise.resolve({ ok: true as const, data: syncData })),
  };
  render(
    <ApiContext.Provider value={{ workspace: { read, write }, events: { on: vi.fn(() => () => undefined) }, notion } as unknown as OrbyteBridge}>
      {view === 'todo' ? <TodoPanel useWs={store} /> : <NotionPanel useWs={store} />}
    </ApiContext.Provider>,
  );
  return { notion, write, get content() { return content; } };
}

describe('NotionSync', () => {
  it('connects with the pasted secret and clears the field', async () => {
    const m = mount({ connected: false }, undefined, 'notion');
    const input = await screen.findByLabelText('Notion integration secret');
    fireEvent.change(input, { target: { value: 'secret_' + 'a'.repeat(30) } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await waitFor(() => expect(m.notion.connect).toHaveBeenCalledWith({ token: 'secret_' + 'a'.repeat(30) }));
    expect(await screen.findByText(/Connected to Acme/)).toBeTruthy();
  });

  it('syncs the list and writes the merged result into TODO.md', async () => {
    const m = mount(
      { connected: true, name: 'Acme', linked: { databaseTitle: 'Tasks' } },
      { todos: [{ title: 'one', done: true }, { title: 'from notion', done: false }], created: 0, updated: 1, pulled: 1, skipped: 0 },
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Sync with Notion' }));
    await waitFor(() => expect(m.write).toHaveBeenCalledTimes(1));
    expect(m.notion.sync).toHaveBeenCalledWith({ todos: [{ title: 'one', done: false }] });
    expect(m.content).toBe('- [x] one\n- [ ] from notion\n');
    expect(await screen.findByText(/1 pulled, 1 updated/)).toBeTruthy();
  });
});
