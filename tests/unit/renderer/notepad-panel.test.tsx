// @vitest-environment jsdom
// NotepadPanel: loads NOTES.md, autosaves with the changed-on-disk check, resolves a conflict without losing the user's
// text, and (with the dictation hook) only the session this view started can write into it. The bridge is a small fake.
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OrbyteBridge } from '../../../src/shared/ipc/api';
import { ApiContext } from '../../../src/renderer/src/project-api';
import { NotepadPanel } from '../../../src/renderer/src/NotepadPanel';
import { useDictation } from '../../../src/renderer/src/dictation';

afterEach(cleanup);

const file = (content: string, hash: string) => ({ ok: true as const, data: { path: 'NOTES.md', content, encoding: 'utf8', eol: 'lf', hash, size: content.length } });
const notFound = { ok: false as const, code: 'NOT_FOUND', message: 'File not found' };
const store = (root: string | null) => ((sel: (s: unknown) => unknown) => sel({ info: root ? { name: 'p', root } : null })) as never;

function mount(opts: { read: ReturnType<typeof vi.fn>; write?: ReturnType<typeof vi.fn>; root?: string | null }) {
  const handlers: Array<(e: unknown) => void> = [];
  const workspace = { read: opts.read, write: opts.write ?? vi.fn(() => Promise.resolve({ ok: true, data: { hash: 'h2', size: 1 } })) };
  const events = { on: vi.fn((name: string, h: (e: unknown) => void) => (name === 'workspace:changed' ? (handlers.push(h), () => undefined) : () => undefined)) };
  render(
    <ApiContext.Provider value={{ workspace, events } as unknown as OrbyteBridge}>
      <NotepadPanel useWs={store(opts.root === undefined ? '/proj' : opts.root)} />
    </ApiContext.Provider>,
  );
  return { workspace, handlers };
}

describe('NotepadPanel', () => {
  it('asks for a folder when none is open', () => {
    const read = vi.fn();
    mount({ read, root: null });
    expect(screen.getByText(/Open a folder to keep notes/)).toBeTruthy();
    expect(read).not.toHaveBeenCalled();
  });

  it('loads an existing note', async () => {
    mount({ read: vi.fn(() => Promise.resolve(file('remember this', 'h1'))) });
    await waitFor(() => expect((screen.getByLabelText('Project notes') as HTMLTextAreaElement).value).toBe('remember this'));
    expect(screen.getByRole('status', { name: '' }).textContent).toBeTruthy();
  });

  it('creates NOTES.md on first edit (create-only), then updates it with the new hash', async () => {
    const write = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, data: { hash: 'h-first', size: 1 } })
      .mockResolvedValueOnce({ ok: true, data: { hash: 'h-second', size: 2 } });
    mount({ read: vi.fn(() => Promise.resolve(notFound)), write });
    const box = (await screen.findByLabelText('Project notes')) as HTMLTextAreaElement;
    await waitFor(() => expect(box.readOnly).toBe(false));
    fireEvent.change(box, { target: { value: 'a' } });
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(write).toHaveBeenLastCalledWith({ path: 'NOTES.md', content: 'a', expectedHash: null });
    await waitFor(() => expect(screen.getByText('Saved')).toBeTruthy());
    fireEvent.change(box, { target: { value: 'ab' } });
    await waitFor(() => expect(write).toHaveBeenCalledTimes(2), { timeout: 3000 });
    expect(write).toHaveBeenLastCalledWith({ path: 'NOTES.md', content: 'ab', expectedHash: 'h-first' });
  });

  it('on a conflict keeps the typed text, offers both ways out, and does not write until chosen', async () => {
    const read = vi.fn().mockResolvedValueOnce(file('mine v1', 'h1')).mockResolvedValue(file('from disk', 'h9'));
    const write = vi.fn().mockResolvedValueOnce({ ok: false, code: 'CONFLICT', message: 'changed' }).mockResolvedValue({ ok: true, data: { hash: 'h10', size: 1 } });
    mount({ read, write });
    const box = (await screen.findByLabelText('Project notes')) as HTMLTextAreaElement;
    await waitFor(() => expect(box.value).toBe('mine v1'));
    fireEvent.change(box, { target: { value: 'mine v2' } });
    expect((await screen.findByText(/changed on disk since it was opened/, undefined, { timeout: 3000 })).textContent).toContain('not been saved');
    expect(box.value).toBe('mine v2');
    expect(write).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Keep mine' }));
    await waitFor(() => expect(write).toHaveBeenCalledTimes(2));
    expect(write).toHaveBeenLastCalledWith({ path: 'NOTES.md', content: 'mine v2', expectedHash: 'h9' });
  });

  it('"Load disk version" replaces the text with what is on disk', async () => {
    const read = vi.fn().mockResolvedValueOnce(file('mine v1', 'h1')).mockResolvedValue(file('from disk', 'h9'));
    const write = vi.fn().mockResolvedValue({ ok: false, code: 'CONFLICT', message: 'changed' });
    mount({ read, write });
    const box = (await screen.findByLabelText('Project notes')) as HTMLTextAreaElement;
    await waitFor(() => expect(box.value).toBe('mine v1'));
    fireEvent.change(box, { target: { value: 'mine v2' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Load disk version' }, { timeout: 3000 }));
    await waitFor(() => expect(box.value).toBe('from disk'));
  });

  it('picks up an outside change when there are no unsaved edits', async () => {
    const read = vi.fn().mockResolvedValueOnce(file('one', 'h1')).mockResolvedValue(file('two', 'h2'));
    const { handlers } = mount({ read });
    const box = (await screen.findByLabelText('Project notes')) as HTMLTextAreaElement;
    await waitFor(() => expect(box.value).toBe('one'));
    await act(async () => handlers.forEach((h) => h({ at: 1 })));
    await waitFor(() => expect(box.value).toBe('two'));
  });
});

describe('dictation ownership', () => {
  function rig() {
    const listeners = new Map<string, (e: unknown) => void>();
    const events = { on: (n: string, h: (e: unknown) => void) => (listeners.set(n, h), () => listeners.delete(n)) } as unknown as OrbyteBridge['events'];
    const voice = {
      status: vi.fn(() => Promise.resolve({ ok: true, data: { state: 'ready' } })),
      start: vi.fn(() => Promise.resolve({ ok: true, data: {} })),
      stop: vi.fn(() => Promise.resolve({ ok: true, data: {} })),
      audio: vi.fn(() => Promise.resolve({ ok: true, data: {} })),
    } as unknown as OrbyteBridge['voice'];
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: vi.fn(() => Promise.resolve({ getTracks: () => [] })) } });
    class Ctx {
      destination = {};
      createScriptProcessor = () => ({ connect: () => ({ connect: () => undefined }), disconnect: () => undefined, onaudioprocess: null });
      createMediaStreamSource = () => ({ connect: () => undefined });
      createGain = () => ({ gain: { value: 1 }, connect: () => ({ connect: () => undefined }) });
      close = () => Promise.resolve();
    }
    vi.stubGlobal('AudioContext', Ctx);
    return { listeners, events, voice };
  }

  it('ignores transcripts when this hook did not start the session, and accepts them once it has', async () => {
    const { listeners, events, voice } = rig();
    const got = vi.fn();
    const { result } = renderHook(() => useDictation(voice, events, got));
    act(() => listeners.get('voice:text')!({ kind: 'partial', text: 'not mine' }));
    expect(got).not.toHaveBeenCalled(); // another view's dictation must not land here
    await act(async () => result.current.toggle());
    await waitFor(() => expect(result.current.listening).toBe(true));
    act(() => listeners.get('voice:text')!({ kind: 'partial', text: 'mine' }));
    expect(got).toHaveBeenCalledWith('partial', 'mine');
    // After the accurate pass the session is over, so later events are ignored again.
    act(() => listeners.get('voice:text')!({ kind: 'refined', text: 'mine, refined' }));
    expect(got).toHaveBeenLastCalledWith('refined', 'mine, refined');
    act(() => listeners.get('voice:text')!({ kind: 'partial', text: 'stray' }));
    expect(got).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();
  });
});
