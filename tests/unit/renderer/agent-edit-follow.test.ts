// @vitest-environment jsdom
// Changed-lines marks for agent edits (workspace store): an approved patch is followed into the editor with its changed
// lines marked (sticky until the user edits or dismisses), an edit accepted in the IDE-bridge review is followed when
// Claude Code writes it, and other outside changes stay non-sticky. Fake API, no Electron.
import { describe, expect, it } from 'vitest';
import { createWorkspaceStore } from '../../../src/renderer/src/workspace-store';
import type { OrbyteApi } from '../../../src/shared/ipc/api';

function fakeApi(files: Record<string, string>) {
  const ok = <T,>(data: T) => Promise.resolve({ ok: true as const, data });
  const hash = (s: string) => `h${s.length}:${s}`;
  const api = {
    workspace: {
      read: ({ path }: { path: string }) =>
        path in files ? ok({ path, content: files[path]!, hash: hash(files[path]!), eol: 'lf', size: files[path]!.length }) : Promise.resolve({ ok: false as const, code: 'NOT_FOUND', message: 'missing' }),
      list: () => ok({ entries: [] }),
    },
    git: {
      status: () => ok({ files: [] }),
      info: () => ok({ branch: 'main' }),
      diff: () => ok({ diff: '', truncated: false }),
    },
  };
  return api as unknown as OrbyteApi;
}

const boot = (files: Record<string, string>) => {
  const s = createWorkspaceStore(fakeApi(files));
  s.setState({ info: { name: 'p', root: '/p' } as never });
  return s;
};

describe('agent edits in the editor', () => {
  it('followChange opens the file and marks the changed lines (sticky); dismissLive clears them', async () => {
    const files = { 'src/a.ts': 'one\ntwo\nthree\n' };
    const s = boot(files);
    await s.getState().openFile('src/a.ts');
    files['src/a.ts'] = 'one\nTWO\nthree\nfour\n';
    await s.getState().followChange('src/a.ts');
    expect(s.getState().file?.path).toBe('src/a.ts');
    expect(s.getState().live).toMatchObject({ path: 'src/a.ts', sticky: true, changes: { added: [2, 4] } });
    s.getState().dismissLive();
    expect(s.getState().live).toBeNull();
  });

  it('a change the user did not ask the agent for fades (not sticky)', async () => {
    const files = { 'b.txt': 'x\n' };
    const s = boot(files);
    await s.getState().openFile('b.txt');
    files['b.txt'] = 'x\ny\n';
    await s.getState().syncFromDisk();
    expect(s.getState().live).toMatchObject({ path: 'b.txt', changes: { added: [2] } });
    expect(s.getState().live?.sticky).toBe(false);
  });

  it('an accepted IDE-bridge edit is followed when it lands on disk (open tab or not)', async () => {
    const files: Record<string, string> = { 'c.txt': 'a\nb\n', 'd.txt': 'keep\n' };
    const s = boot(files);
    await s.getState().openFile('d.txt');
    await s.getState().expectChange('c.txt');
    await s.getState().syncFromDisk(); // nothing written yet
    expect(s.getState().live).toBeNull();
    files['c.txt'] = 'a\nB\n';
    await s.getState().syncFromDisk();
    expect(s.getState().file?.path).toBe('c.txt');
    expect(s.getState().live).toMatchObject({ path: 'c.txt', sticky: true });
    // Followed once only.
    s.getState().dismissLive();
    await s.getState().syncFromDisk();
    expect(s.getState().live).toBeNull();
  });

  it('an expected edit to an open tab is sticky too', async () => {
    const files = { 'e.txt': '1\n2\n' };
    const s = boot(files);
    await s.getState().openFile('e.txt');
    await s.getState().expectChange('e.txt');
    files['e.txt'] = '1\n2\n3\n';
    await s.getState().syncFromDisk();
    expect(s.getState().live).toMatchObject({ path: 'e.txt', sticky: true, changes: { added: [3] } });
  });
});
