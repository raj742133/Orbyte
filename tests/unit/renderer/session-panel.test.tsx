// @vitest-environment jsdom
// SessionPanel: Environment / Context / Connectors / Outputs / Changes / Background tasks, plus the Instructions editor
// (CLAUDE.md for everyone, CLAUDE.local.md for "only me"). The bridge is a small fake; nothing here touches disk.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OrbyteBridge } from '../../../src/shared/ipc/api';
import { ApiContext } from '../../../src/renderer/src/project-api';
import { SessionPanel, contextPercent, isNewFile, lineCount } from '../../../src/renderer/src/SessionPanel';

afterEach(cleanup);

const ok = <T,>(data: T) => Promise.resolve({ ok: true as const, data });
const store = (followChange = vi.fn()) => {
  const state = { info: { name: 'proj', root: '/work/proj' }, followChange };
  const useWs = ((sel: (s: unknown) => unknown) => sel(state)) as never as { getState: () => typeof state };
  (useWs as { getState: () => typeof state }).getState = () => state;
  return useWs as never;
};

function mount(files: { content?: string }) {
  const handlers: Record<string, (e: unknown) => void> = {};
  const writes: { path: string; content: string; expectedHash: string | null }[] = [];
  const read = vi.fn((a: { path: string }) =>
    a.path === 'CLAUDE.md' && files.content !== undefined
      ? ok({ path: a.path, content: files.content, encoding: 'utf8', eol: 'lf', hash: 'h1', size: files.content.length })
      : Promise.resolve({ ok: false as const, code: 'NOT_FOUND', message: 'nf' }),
  );
  const write = vi.fn((a: { path: string; content: string; expectedHash: string | null }) => {
    writes.push(a);
    return ok({ hash: 'h2', size: a.content.length });
  });
  const followChange = vi.fn();
  const api = {
    workspace: { read, write },
    git: {
      status: () =>
        ok({
          isRepo: true,
          branch: 'review-risks',
          files: [
            { path: 'src/a.ts', index: ' ', worktree: 'M' },
            { path: 'notes/new.md', index: ' ', worktree: '?' },
          ],
        }),
    },
    tasks: {
      list: () =>
        ok([
          { id: 't1', title: 'Fix the bug', status: 'running', updatedAt: Date.now() },
          { id: 't2', title: 'Old chat', status: 'completed', updatedAt: Date.now() - 120000 },
        ]),
    },
    providers: { list: () => ok([{ id: 'p1', label: 'Claude Code', kind: 'cli', enabled: true }]) },
    events: { on: vi.fn((ch: string, fn: (e: unknown) => void) => { handlers[ch] = fn; return () => undefined; }) },
    context: { list: () => ok([]) },
  };
  render(
    <ApiContext.Provider value={api as unknown as OrbyteBridge}>
      <SessionPanel useWs={store(followChange)} />
    </ApiContext.Provider>,
  );
  return { read, write, writes, followChange, handlers };
}

describe('helpers', () => {
  it('computes context percent, new-file detection and line counts', () => {
    expect(contextPercent({ contextTokens: 50_000, contextWindow: 200_000 })).toBe(25);
    expect(contextPercent({ contextTokens: 1, contextWindow: 1_000_000 })).toBe(1);
    expect(contextPercent({ contextTokens: 9e9, contextWindow: 10 })).toBe(100);
    expect(contextPercent({})).toBeNull();
    expect(isNewFile({ index: ' ', worktree: '?' })).toBe(true);
    expect(isNewFile({ index: 'A', worktree: ' ' })).toBe(true);
    expect(isNewFile({ index: ' ', worktree: 'M' })).toBe(false);
    expect(lineCount('')).toBe(0);
    expect(lineCount('a\nb\n')).toBe(2);
  });
});

describe('SessionPanel', () => {
  it('shows folder, branch, outputs, changes, connectors and background tasks', async () => {
    mount({});
    expect(await screen.findByText('review-risks')).toBeTruthy();
    expect(screen.getByText('proj')).toBeTruthy();
    expect(await screen.findByText('notes/new.md')).toBeTruthy(); // Outputs (new file)
    expect(screen.getByText('src/a.ts')).toBeTruthy(); // Changes
    expect(await screen.findByText('Claude Code')).toBeTruthy(); // Connectors
    expect(screen.getByText('Fix the bug')).toBeTruthy(); // Background task
    expect(screen.getByText('Shows after the first run.')).toBeTruthy();
  });

  it('opens a changed file through followChange', async () => {
    const m = mount({});
    fireEvent.click(await screen.findByText('src/a.ts'));
    expect(m.followChange).toHaveBeenCalledWith('src/a.ts');
  });

  it('shows the context meter once a run reports usage', async () => {
    const m = mount({});
    await screen.findByText('review-risks');
    await waitFor(() => expect(m.handlers['tasks:usage']).toBeTruthy());
    m.handlers['tasks:usage']!({ cli: 'claude', at: 1, contextTokens: 50_000, contextWindow: 200_000 });
    expect(await screen.findByRole('progressbar', { name: 'Context used' })).toBeTruthy();
    expect(screen.getByText(/25% · /)).toBeTruthy();
  });

  it('branch menu offers Copy branch name', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.assign(navigator, { clipboard: { writeText } });
    mount({});
    fireEvent.click(await screen.findByRole('button', { name: 'Branch menu' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy branch name' }));
    expect(writeText).toHaveBeenCalledWith('review-risks');
  });

  it('edits CLAUDE.md with the hash it read, and personal instructions go to CLAUDE.local.md create-only', async () => {
    const m = mount({ content: '# Rules\n' });
    fireEvent.click(await screen.findByRole('button', { name: /Instructions/ }));
    const box = (await screen.findByLabelText('CLAUDE.md content')) as HTMLTextAreaElement;
    await waitFor(() => expect(box.value).toBe('# Rules\n'));
    fireEvent.change(box, { target: { value: '# Rules\n- be brief\n' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(m.writes).toHaveLength(1));
    expect(m.writes[0]).toEqual({ path: 'CLAUDE.md', content: '# Rules\n- be brief\n', expectedHash: 'h1' });

    fireEvent.click(screen.getByRole('tab', { name: 'Only me' }));
    const local = (await screen.findByLabelText('CLAUDE.local.md content')) as HTMLTextAreaElement;
    fireEvent.change(local, { target: { value: 'private' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(m.writes).toHaveLength(2));
    expect(m.writes[1]).toEqual({ path: 'CLAUDE.local.md', content: 'private', expectedHash: null });
  });
});
