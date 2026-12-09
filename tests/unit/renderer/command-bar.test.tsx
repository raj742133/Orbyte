// @vitest-environment jsdom
// Command bar: typed app question -> answer + pointer ring on the right element; side-effect plans wait for Yes; the voice
// shortcut refuses without the speech model or microphone, does nothing when switched off, and (with a mocked mic and
// transcriber) runs the spoken words through the same pipeline. No real audio anywhere.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import { CommandBar } from '../../../src/renderer/src/CommandBar';
import { Pointer } from '../../../src/renderer/src/Pointer';
import { ProjectsContext, INSERT_PROMPT_EVENT, type ProjectsValue } from '../../../src/renderer/src/projects-context';
import { DEFAULT_SETTINGS, type Settings } from '../../../src/shared/schemas/app';
import type { AppStore } from '../../../src/renderer/src/store';

type Listener = (p: any) => void;
let listeners: Record<string, Listener[]>;
let voiceState: 'missing' | 'ready';
let voice: Record<string, ReturnType<typeof vi.fn>>;

function setup(settings: Partial<Settings> = {}) {
  const useStore = create(() => ({ settings: { ...DEFAULT_SETTINGS, ...settings }, update: vi.fn() })) as unknown as AppStore;
  const projects: ProjectsValue = {
    list: [{ id: 'p1', name: 'api', root: 'C:/x/api', agents: 0, terminals: 0 } as never],
    current: 'p1',
    chats: { p1: [{ id: 't9', title: 'Add OAuth', status: 'awaiting-approval', updatedAt: Date.now(), createdAt: 1 } as never] },
    select: vi.fn(),
    add: vi.fn(),
    remove: vi.fn(),
    rename: vi.fn(),
    labelOf: () => 'api',
    refreshChats: vi.fn(),
  };
  render(
    <ProjectsContext.Provider value={projects}>
      <button type="button" data-point="board-tab">Board</button>
      <button type="button" data-point="session-row" data-task="t9">Add OAuth</button>
      <CommandBar useStore={useStore} />
      <Pointer />
    </ProjectsContext.Provider>,
  );
  return { projects };
}

beforeEach(() => {
  listeners = {};
  voiceState = 'ready';
  voice = {
    status: vi.fn(async () => ({ ok: true, data: { state: voiceState, downloadBytes: 668_000_000, receivedBytes: 0, error: null } })),
    start: vi.fn(async () => ({ ok: true, data: {} })),
    stop: vi.fn(async () => {
      // The mocked transcriber: final words, then done (what the worker sends after stop).
      setTimeout(() => {
        for (const cb of listeners['voice:text'] ?? []) cb({ kind: 'final', text: spoken });
        for (const cb of listeners['voice:text'] ?? []) cb({ kind: 'done', text: '' });
      }, 0);
      return { ok: true, data: {} };
    }),
    audio: vi.fn(async () => ({ ok: true, data: {} })),
    download: vi.fn(),
    cancel: vi.fn(),
  };
  (window as any).orbyte = {
    voice,
    events: { on: (name: string, cb: Listener) => ((listeners[name] ??= []).push(cb), () => undefined) },
  };
  // Layout for the pointer: jsdom has no boxes.
  vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ left: 900, top: 10, width: 80, height: 28, right: 980, bottom: 38, x: 900, y: 10, toJSON: () => ({}) } as DOMRect);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as any).orbyte;
  delete (navigator as any).mediaDevices;
  delete (globalThis as any).AudioContext;
});
let spoken = '';

const openBar = () => fireEvent.keyDown(window, { code: 'Space', key: ' ', altKey: true });
const type = (text: string) => fireEvent.change(screen.getByLabelText('What do you want to do?'), { target: { value: text } });
const enter = () => fireEvent.keyDown(screen.getByLabelText('What do you want to do?'), { key: 'Enter' });

describe('CommandBar app questions', () => {
  it('answers in text and rings the element it talks about', async () => {
    setup();
    openBar();
    type('where is the board?');
    expect(screen.getByText('Answer this question')).toBeTruthy();
    enter();
    expect(screen.getByTestId('cmdbar-answer').textContent).toMatch(/The Board is the Board (button in the dock|tab in the top bar)/);
    const ring = await screen.findByTestId('pointer');
    expect(ring.getAttribute('data-target')).toBe('board-tab');
    expect(ring.querySelector('.pointer-ring')).toBeTruthy();
    expect(ring.querySelector('.pointer-arrow')).toBeTruthy();
  });
  it('which session needs me -> the waiting chat, pointed at by its sidebar row', async () => {
    setup();
    openBar();
    type('which session needs me');
    enter();
    expect(screen.getByTestId('cmdbar-answer').textContent).toMatch(/“Add OAuth” in api/);
    expect((await screen.findByTestId('pointer')).getAttribute('data-target')).toBe('session:t9');
  });
});

describe('CommandBar confirmation', () => {
  it('a side-effect plan waits for Yes; Esc drops it and nothing runs', () => {
    setup();
    const typed = vi.fn();
    window.addEventListener(INSERT_PROMPT_EVENT, typed);
    openBar();
    type('send fix the tests to api');
    enter();
    expect(screen.getByRole('alertdialog', { name: 'Confirm this plan' }).textContent).toMatch(/Do this\?.*Type “fix the tests”/);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByText('Cancelled. Nothing was done.')).toBeTruthy();
    vi.useFakeTimers();
    act(() => void vi.advanceTimersByTime(200));
    vi.useRealTimers();
    expect(typed).not.toHaveBeenCalled();
    window.removeEventListener(INSERT_PROMPT_EVENT, typed);
  });
  it('Enter on the plan is the yes', async () => {
    const { projects } = setup();
    const typed = vi.fn();
    window.addEventListener(INSERT_PROMPT_EVENT, typed);
    openBar();
    type('send fix the tests to api');
    enter();
    enter(); // yes
    await new Promise((r) => setTimeout(r, 80));
    expect(projects.select).toHaveBeenCalledWith('p1');
    expect(typed).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: 'Command bar' })).toBeNull();
    window.removeEventListener(INSERT_PROMPT_EVENT, typed);
  });
});

describe('CommandBar Notion writes', () => {
  const notionApi = (status: { connected: boolean; linked?: { databaseTitle?: string } }) => {
    const n = {
      status: vi.fn(async () => ({ ok: true, data: status })),
      add: vi.fn(async (r: { title: string; date: string | null }) => ({ ok: true, data: { added: true, title: r.title, databaseTitle: 'Project tasks', dateColumn: r.date ? 'Date' : null } })),
      connect: vi.fn(),
    };
    (window as any).orbyte.notion = n;
    return n;
  };
  const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
  it('names the database and the text, and No / Esc / closing never write', async () => {
    setup();
    const n = notionApi({ connected: true, linked: { databaseTitle: 'Project tasks' } });
    openBar();
    type('add buy milk to Notion');
    expect(screen.getByText(/asks first/)).toBeTruthy();
    enter();
    await flush();
    const plan = screen.getByRole('alertdialog', { name: 'Confirm this plan' });
    expect(plan.textContent).toMatch(/Add “buy milk” as a new item in the Notion database “Project tasks”/);
    expect(n.status).toHaveBeenCalledWith({ projectId: 'p1' });
    fireEvent.click(screen.getByRole('button', { name: /^No/ }));
    expect(screen.getByText('Cancelled. Nothing was done.')).toBeTruthy();
    type('add buy milk to Notion');
    enter();
    await flush();
    fireEvent.keyDown(window, { key: 'Escape' });
    type('add buy milk to Notion');
    enter();
    await flush();
    fireEvent.keyDown(window, { key: 'Escape' }); // no
    fireEvent.keyDown(window, { key: 'Escape' }); // close
    await flush();
    expect(n.add).not.toHaveBeenCalled();
    expect((window as any).orbyte.notion.connect).not.toHaveBeenCalled();
  });
  it('Enter (yes) writes once through main, with today for planner items', async () => {
    setup();
    const n = notionApi({ connected: true, linked: { databaseTitle: 'Project tasks' } });
    openBar();
    type('add to my Notion planner for today: call the bank');
    enter();
    await flush();
    expect(screen.getByRole('alertdialog', { name: 'Confirm this plan' }).textContent).toMatch(/dated today \(\d{4}-\d{2}-\d{2}\)/);
    enter(); // yes
    await flush();
    expect(n.add).toHaveBeenCalledTimes(1);
    expect(n.add.mock.calls[0]![0]).toMatchObject({ title: 'call the bank', date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), projectId: 'p1' });
    expect(screen.queryByRole('dialog', { name: 'Command bar' })).toBeNull();
  });
  it('not connected / not linked: says so, offers the Notion settings, proposes nothing and never asks for the secret', async () => {
    setup();
    const n = notionApi({ connected: false });
    const go = vi.fn();
    window.addEventListener('orbyte:go-pane', go);
    openBar();
    type('add buy milk to Notion');
    enter();
    await flush();
    expect(screen.getByText(/Notion is not connected, so nothing was done/)).toBeTruthy();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(document.querySelector('input[type="password"]')).toBeNull();
    enter(); // Enter on a notice does nothing harmful
    await flush();
    expect(n.add).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Open Notion settings' }));
    expect((go.mock.calls[0]![0] as CustomEvent).detail).toMatchObject({ area: 'notes' });
    expect(localStorage.getItem('orbyte:notes-tab')).toBe('notion');
    window.removeEventListener('orbyte:go-pane', go);

    notionApi({ connected: true });
    openBar();
    type('note in Notion: ideas');
    enter();
    await flush();
    expect(screen.getByText(/api is not linked to a Notion database yet/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open Notion settings' })).toBeTruthy();
  });
});

const holdKey = () => fireEvent.keyDown(window, { code: 'Space', key: ' ', ctrlKey: true, altKey: true });
const releaseKey = () => fireEvent.keyUp(window, { code: 'Space', key: ' ' });
function fakeMic(fail?: DOMException) {
  (navigator as any).mediaDevices = { getUserMedia: vi.fn(async () => (fail ? Promise.reject(fail) : { getTracks: () => [{ stop: vi.fn() }] })) };
  (globalThis as any).AudioContext = class {
    destination = {};
    createScriptProcessor = () => ({ connect: (x: unknown) => x, disconnect: vi.fn(), onaudioprocess: null });
    createMediaStreamSource = () => ({ connect: vi.fn() });
    createGain = () => ({ gain: { value: 1 }, connect: (x: unknown) => x });
    close = vi.fn(async () => undefined);
  };
}

describe('CommandBar hold-to-talk', () => {
  it('refuses to listen without the speech model and offers the download (asked first, nothing downloaded yet)', async () => {
    voiceState = 'missing';
    fakeMic();
    setup();
    holdKey();
    expect(await screen.findByText(/Voice commands need the on-device speech model \(about 668 MB/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Get the speech model…' })).toBeTruthy();
    expect(voice.download).not.toHaveBeenCalled();
    expect(voice.start).not.toHaveBeenCalled();
    expect(screen.getByLabelText('What do you want to do?')).toBeTruthy(); // typing still works
  });
  it('says where to turn the microphone on when access is refused', async () => {
    fakeMic(new DOMException('denied', 'NotAllowedError'));
    setup();
    holdKey();
    expect(await screen.findByText(/Windows Settings > Privacy & security > Microphone.*Typing still works/)).toBeTruthy();
    expect(voice.start).not.toHaveBeenCalled();
  });
  it('does nothing at all when voice commands are off', async () => {
    fakeMic();
    setup({ voiceCommands: false });
    holdKey();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('dialog', { name: 'Command bar' })).toBeNull();
    expect(voice.status).not.toHaveBeenCalled();
  });
  it('listens while held, then runs the words; a spoken plan still needs a spoken or typed yes', async () => {
    fakeMic();
    setup();
    spoken = 'where is the board';
    holdKey();
    expect(await screen.findByText('Listening…')).toBeTruthy();
    await act(async () => void (await new Promise((r) => setTimeout(r, 300))));
    for (const cb of listeners['voice:text'] ?? []) act(() => cb({ kind: 'partial', text: 'where is' }));
    expect(screen.getByTestId('cmdbar-listening').textContent).toMatch(/where is/);
    releaseKey();
    expect(await screen.findByTestId('cmdbar-answer')).toBeTruthy();
    expect(screen.getByTestId('cmdbar-answer').textContent).toMatch(/Heard “where is the board”/);
    expect((await screen.findByTestId('pointer')).getAttribute('data-target')).toBe('board-tab');

    // A plan by voice: confirm, then answer "no" by voice -> nothing runs.
    const typed = vi.fn();
    window.addEventListener(INSERT_PROMPT_EVENT, typed);
    spoken = 'send fix the tests to api';
    holdKey();
    await act(async () => void (await new Promise((r) => setTimeout(r, 300))));
    releaseKey();
    expect(await screen.findByRole('alertdialog', { name: 'Confirm this plan' })).toBeTruthy();
    spoken = 'no thanks';
    holdKey();
    expect(await screen.findByText('Listening for yes or no…')).toBeTruthy();
    await act(async () => void (await new Promise((r) => setTimeout(r, 300))));
    releaseKey();
    expect(await screen.findByText('Cancelled. Nothing was done.')).toBeTruthy();
    await new Promise((r) => setTimeout(r, 80));
    expect(typed).not.toHaveBeenCalled();
    window.removeEventListener(INSERT_PROMPT_EVENT, typed);
  });
  it('Esc while holding cancels; nothing runs', async () => {
    fakeMic();
    setup();
    spoken = 'send fix the tests to api';
    holdKey();
    await screen.findByText('Listening…');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(await screen.findByText('Stopped listening. Nothing was done.')).toBeTruthy();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});
