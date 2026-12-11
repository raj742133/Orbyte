// Voice commands, app answers, confirmation and the pointer: the pure parts (no microphone, no DOM).
import { describe, expect, it, vi } from 'vitest';
import { createAltGrGuard, createConfirmGate, holdStep, isVoiceDown, isVoiceUp, keyName, MIN_HOLD_MS, parseVoiceKey, specFromEvent, spokenAnswer, type HoldState } from '../../src/renderer/src/voice-hold';
import { describeIntent, describeNotion, localDate, needsConfirm, parseIntent, type Intent } from '../../src/renderer/src/intent';
import { answerAppQuestion, bestHelpSnippet, type AppSnapshot } from '../../src/renderer/src/app-answers';
import { PointArgs, UiPointEvent } from '../../src/shared/schemas/point';
import { DEFAULT_SETTINGS, Settings, VoiceKey } from '../../src/shared/schemas/app';
import { extractPointMarkers, POINT_MARKER_HINT, UI_LOCATE_REQUEST } from '../../src/main/agent/point-at';
import { antigravityToolLines, needsOrbyteTools } from '../../src/main/agent/tool-hint';
import { isPopupRequest, popupSize } from '../../src/main/browser';
import type { LineItem } from '../../src/renderer/src/status-line';

const key = (code: string, mods: Partial<{ ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }> = {}, k?: string) => ({ code, key: k, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...mods });

describe('hold-to-talk shortcut', () => {
  it('parses the default and rejects bad specs (same rule as the settings schema)', () => {
    expect(parseVoiceKey('Ctrl+Alt+Space')).toEqual({ ctrl: true, alt: true, shift: false, meta: false, key: 'Space' });
    expect(parseVoiceKey('Space')).toBeNull();
    expect(parseVoiceKey('Ctrl+Ctrl+A')).toBeNull();
    expect(parseVoiceKey('Hyper+A')).toBeNull();
    for (const ok of ['Ctrl+Alt+Space', 'Ctrl+Shift+V', 'Alt+F9', 'Meta+1']) {
      expect(VoiceKey.safeParse(ok).success).toBe(true);
      expect(parseVoiceKey(ok)).not.toBeNull();
    }
    expect(VoiceKey.safeParse('Space').success).toBe(false);
    expect(Settings.parse(DEFAULT_SETTINGS).voiceKey).toBe('Ctrl+Alt+Space');
    expect(DEFAULT_SETTINGS.voiceCommands).toBe(true);
  });
  it('matches the exact chord on keydown and any part of it on keyup', () => {
    const k = parseVoiceKey('Ctrl+Alt+Space')!;
    expect(isVoiceDown(key('Space', { ctrlKey: true, altKey: true }), k)).toBe(true);
    expect(isVoiceDown(key('Space', { altKey: true }), k)).toBe(false); // Alt+Space is the command bar
    expect(isVoiceDown(key('Space', { ctrlKey: true, altKey: true, shiftKey: true }), k)).toBe(false);
    expect(isVoiceUp(key('Space'), k)).toBe(true);
    expect(isVoiceUp(key('ControlLeft', {}, 'Control'), k)).toBe(true);
    expect(isVoiceUp(key('AltRight', {}, 'AltGraph'), k)).toBe(true);
    expect(isVoiceUp(key('KeyA', {}, 'a'), k)).toBe(false);
    expect(keyName('KeyQ')).toBe('Q');
    expect(keyName('Digit7')).toBe('7');
    expect(keyName('Enter')).toBeNull();
    expect(specFromEvent(key('KeyV', { ctrlKey: true, shiftKey: true }))).toBe('Ctrl+Shift+V');
    expect(specFromEvent(key('KeyV'))).toBeNull();
  });
  it('AltGr+Space (reported as Ctrl+Alt+Space) never starts hold-to-talk; real Ctrl+Alt+Space still does', () => {
    const k = parseVoiceKey('Ctrl+Alt+Space')!;
    const withState = (code: string, mods: Parameters<typeof key>[1], k2: string | undefined, altGraph: boolean) => ({ ...key(code, mods, k2), getModifierState: (m: string) => m === 'AltGraph' && altGraph });
    // Signal 1: the event says AltGraph is held.
    const altGrSpace = withState('Space', { ctrlKey: true, altKey: true }, ' ', true);
    expect(isVoiceDown(altGrSpace, k)).toBe(false);
    expect(specFromEvent(withState('KeyE', { ctrlKey: true, altKey: true }, '€', true))).toBeNull();
    // Real Ctrl+Alt+Space from the left keys: modifier state says no AltGraph.
    const realSpace = withState('Space', { ctrlKey: true, altKey: true }, ' ', false);
    expect(isVoiceDown(realSpace, k)).toBe(true);

    // Signal 2: the guard remembers that the Alt went down as AltGr, even when the Space event reports no AltGraph state.
    const g = createAltGrGuard();
    g.note(key('ControlLeft', { ctrlKey: true }, 'Control'), true); // Windows' synthetic left Ctrl
    g.note(key('AltRight', { ctrlKey: true, altKey: true }, 'AltGraph'), true);
    const bare = key('Space', { ctrlKey: true, altKey: true }, ' ');
    expect(g.isAltGr(bare)).toBe(true);
    expect(isVoiceDown(bare, k, g.isAltGr(bare))).toBe(false);
    g.note(key('AltRight', {}, 'AltGraph'), false); // AltGr released
    g.note(key('AltLeft', { ctrlKey: true, altKey: true }, 'Alt'), true); // now a real left Alt with Ctrl
    expect(g.isAltGr(bare)).toBe(false);
    expect(isVoiceDown(bare, k, g.isAltGr(bare))).toBe(true);
    // Losing focus forgets a held AltGr (its keyup would never arrive).
    g.note(key('AltRight', { altKey: true }, 'AltGraph'), true);
    g.reset();
    expect(g.isAltGr(bare)).toBe(false);
  });
  it('hold state machine: start on press, run on release, cancel on Esc, a quick tap is not a command', () => {
    let s: HoldState = { kind: 'idle' };
    let r = holdStep(s, { type: 'down', at: 0 });
    expect(r.effect).toBe('start');
    s = r.state;
    expect(holdStep(s, { type: 'down', at: 50 }).effect).toBeNull(); // auto-repeat while held
    r = holdStep(s, { type: 'up', at: MIN_HOLD_MS + 10 });
    expect(r).toEqual({ state: { kind: 'transcribing' }, effect: 'stop' });
    // Pressing the shortcut again while it transcribes cancels.
    expect(holdStep(r.state, { type: 'down', at: 900 })).toEqual({ state: { kind: 'idle' }, effect: 'cancel' });
    expect(holdStep({ kind: 'listening', since: 0 }, { type: 'esc' })).toEqual({ state: { kind: 'idle' }, effect: 'cancel' });
    expect(holdStep({ kind: 'transcribing' }, { type: 'esc' }).effect).toBe('cancel');
    expect(holdStep({ kind: 'idle' }, { type: 'esc' }).effect).toBeNull();
    expect(holdStep({ kind: 'listening', since: 0 }, { type: 'up', at: MIN_HOLD_MS - 1 })).toEqual({ state: { kind: 'idle' }, effect: 'too-short' });
    expect(holdStep({ kind: 'idle' }, { type: 'up', at: 1000 }).effect).toBeNull();
    expect(holdStep({ kind: 'transcribing' }, { type: 'finished' }).state).toEqual({ kind: 'idle' });
  });
});

describe('confirmation gate', () => {
  it('runs a plan only after a yes, at most once', () => {
    const run = vi.fn();
    const g = createConfirmGate<string>(run);
    expect(g.answer(true)).toBe(false); // nothing proposed
    g.propose('write TODO.md');
    expect(g.pending).toBe('write TODO.md');
    expect(g.answer(false)).toBe(false);
    expect(run).not.toHaveBeenCalled();
    expect(g.answer(true)).toBe(false); // the no consumed it
    g.propose('a');
    g.propose('b'); // a new plan replaces the old one
    g.cancel();
    expect(g.answer(true)).toBe(false);
    expect(run).not.toHaveBeenCalled();
    g.propose('c');
    expect(g.answer(true)).toBe(true);
    expect(g.answer(true)).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith('c');
  });
  it('spoken yes / no, and anything else keeps waiting', () => {
    for (const y of ['Yes', 'yeah do it', 'Okay.', 'go ahead', 'sure']) expect(spokenAnswer(y)).toBe('yes');
    for (const n of ['No', 'nope', 'cancel that', "don't", 'never mind']) expect(spokenAnswer(n)).toBe('no');
    for (const x of ['', 'maybe', 'what is this', 'yesterday was fine']) expect(spokenAnswer(x)).toBeNull();
  });
  it('every plan that changes something needs a yes; navigation does not', () => {
    const p = [{ id: 'p1', label: 'api' }];
    const cur = p[0]!;
    const plans: Array<[string, boolean]> = [
      ['send fix the tests to api', true],
      ['add to-do write the release notes', true],
      ['remind me to call Sam', true],
      ['run npm test', true],
      ['open api', false],
      ['go to board', false],
      ['switch to agent', false],
      ['new chat in api', false],
    ];
    for (const [text, confirm] of plans) {
      const i = parseIntent(text, p, cur, []);
      expect(i, text).not.toBeNull();
      expect(needsConfirm(i as Intent), text).toBe(confirm);
    }
    expect(parseIntent('add to-do write the release notes', p, cur, [])).toEqual({ kind: 'todo', projectId: 'p1', label: 'api', text: 'write the release notes' });
    expect(parseIntent('run `npm test`', p, cur, [])).toEqual({ kind: 'run', projectId: 'p1', label: 'api', command: 'npm test' });
    expect(parseIntent('run npm test', p, null, [])).toBeNull(); // no project, nothing to run in
    expect(describeIntent(parseIntent('run npm test', p, cur, [])!)).toBe('Run “npm test” in a terminal in api');
  });
});

describe('Notion intents', () => {
  const p = [{ id: 'p1', label: 'api' }];
  const cur = p[0]!;
  const T = '2026-12-09';
  const parse = (s: string) => parseIntent(s, p, cur, [], T);
  const item = (text: string, date: string | null = null) => ({ kind: 'notion', projectId: 'p1', label: 'api', text, date });
  it('parses "add … to Notion", planner-for-today and "note in Notion" (typed or spoken)', () => {
    expect(parse('add buy milk to Notion')).toEqual(item('buy milk'));
    expect(parse('Add buy milk to my notion.')).toEqual(item('buy milk')); // a transcript's full stop
    expect(parse('add task write the release notes to Notion')).toEqual(item('write the release notes')); // Notion, not TODO.md
    expect(parse('put a to-do: fix login in my Notion database')).toEqual(item('fix login'));
    expect(parse('add to my Notion planner for today: call the bank')).toEqual(item('call the bank', T));
    expect(parse('add call the bank to my Notion planner')).toEqual(item('call the bank', T));
    expect(parse('add call the bank to Notion for today')).toEqual(item('call the bank', T));
    expect(parse('add to Notion: “ideas for the launch”')).toEqual(item('ideas for the launch'));
    expect(parse('note in Notion: ideas for the launch')).toEqual(item('ideas for the launch'));
    expect(parse('jot down in notion - ask Sam about pricing')).toEqual(item('ask Sam about pricing'));
  });
  it('needs a project (the database link is per project) and real text', () => {
    expect(parseIntent('add buy milk to Notion', p, null, [], T)).toBeNull();
    expect(parse('add to Notion:')).toBeNull();
    expect(parse('open notion')).toBeNull();
    expect(parse('how do I sync notion')).toBeNull();
    expect(parse('add to-do read the Notion docs')).toEqual({ kind: 'todo', projectId: 'p1', label: 'api', text: 'read the Notion docs' }); // TODO.md, not Notion
    expect((parse(`add ${'x'.repeat(400)} to Notion`) as { text: string }).text).toHaveLength(300);
  });
  it('is a side effect: always behind Yes/No, and the plan names the database, the text and the day', () => {
    const i = parse('add to my Notion planner for today: call the bank')!;
    expect(needsConfirm(i)).toBe(true);
    expect(describeNotion(i as Extract<Intent, { kind: 'notion' }>, 'Project tasks')).toBe('Add “call the bank” as a new item in the Notion database “Project tasks”, dated today (2026-12-09)');
    expect(describeIntent(parse('add buy milk to Notion')!)).toBe('Add “buy milk” as a new item in the Notion database linked to api');
    expect(localDate(new Date(2026, 0, 5))).toBe('2026-01-05');
  });
});

const item = (o: Partial<LineItem>): LineItem => ({ projectId: 'p1', project: 'api', taskId: 't1', title: 'Fix login', state: 'working', at: 1, ...o });
const snap = (o: Partial<AppSnapshot> = {}): AppSnapshot => ({
  layout: 'chat',
  current: { id: 'p1', label: 'api', agents: 0, terminals: 0 },
  projects: [
    { id: 'p1', label: 'api', agents: 0, terminals: 2 },
    { id: 'p2', label: 'web', agents: 0, terminals: 0 },
  ],
  line: [],
  voiceOn: true,
  voiceKey: 'Ctrl+Alt+Space',
  ...o,
});

describe('answers about Orbyte', () => {
  it('which session needs me: the waiting chat, pointed at by its row', () => {
    const a = answerAppQuestion('Which session needs me?', snap({ line: [item({ taskId: 'w1', title: 'Add OAuth', state: 'waiting', project: 'web', projectId: 'p2' }), item({})] }))!;
    expect(a.text).toMatch(/One chat needs you: “Add OAuth” in web/);
    expect(a.point).toEqual({ target: 'session:w1', label: 'Needs you' });
    const none = answerAppQuestion('what needs my attention', snap())!;
    expect(none.text).toMatch(/Nothing needs you/);
    expect(none.point?.target).toBe('status-line');
    const done = answerAppQuestion('anything waiting for me', snap({ line: [item({ taskId: 'd1', state: 'done' })] }))!;
    expect(done.text).toMatch(/Nothing is waiting.*One chat finished/);
    expect(done.point?.target).toBe('session:d1');
  });
  it("what's running: working chats and open terminals", () => {
    const a = answerAppQuestion("what's running", snap({ line: [item({ taskId: 'r1' })] }))!;
    expect(a.text).toMatch(/One chat is working: “Fix login” in api\. Terminals open: 2 in api\./);
    expect(a.point?.target).toBe('session:r1');
    expect(answerAppQuestion('is anything running?', snap({ projects: [] }))!.text).toMatch(/Nothing is running/);
  });
  it('where is X: the right element in each layout', () => {
    const agent = answerAppQuestion('where is the board', snap())!;
    expect(agent.text).toMatch(/Board tab in the top bar/);
    expect(agent.point?.target).toBe('board-tab');
    expect(answerAppQuestion('where is the board', snap({ layout: 'ide' }))!.text).toMatch(/Board button in the dock \(Alt\+5\)/);
    const todos = answerAppQuestion('where are my to-dos?', snap())!;
    expect(todos.text).toMatch(/Notes > To-dos.*TODO\.md/);
    expect(todos.point?.target).toBe('notes-tab');
    expect(answerAppQuestion("where's settings", snap())!.point?.target).toBe('settings-button');
    expect(answerAppQuestion('how do I find the terminal', snap())!.point?.target).toBe('terminal-button');
  });
  it('how do I fork a chat, and other how-to questions from the Help text', () => {
    const f = answerAppQuestion('how do I fork a chat', snap())!;
    expect(f.text).toMatch(/Fork/);
    expect(f.point?.target).toBe('sidebar');
    const h = answerAppQuestion('how do I switch layouts?', snap())!;
    expect(h).not.toBeNull();
    expect(h.text).toMatch(/Help > /);
    expect(bestHelpSnippet('zzz qqq')).toBeNull();
  });
  it('voice questions follow the switch; non-questions are not answered', () => {
    expect(answerAppQuestion('how do I use voice commands', snap())!.text).toMatch(/Hold Ctrl\+Alt\+Space/);
    expect(answerAppQuestion('how do I use voice commands', snap({ voiceOn: false }))!.text).toMatch(/View > Voice commands/);
    expect(answerAppQuestion('banana', snap())).toBeNull();
    expect(answerAppQuestion('', snap())).toBeNull();
  });
});

describe('pointer targets', () => {
  it('point_at arguments and the ui:point event accept registry ids only', () => {
    expect(PointArgs.safeParse({ target: 'board-tab', label: 'Here' }).success).toBe(true);
    expect(PointArgs.safeParse({ target: '#root' }).success).toBe(false);
    expect(PointArgs.safeParse({ target: 'board-tab', extra: 1 }).success).toBe(false);
    expect(PointArgs.safeParse({ target: 'board-tab', label: 'x'.repeat(81) }).success).toBe(false);
    expect(UiPointEvent.safeParse({ projectId: 'p1', target: 'status-line', at: 1 }).success).toBe(true);
  });
});

describe('[[point:id]] markers (Antigravity)', () => {
  it('strips markers, keeps one valid id, drops unknown ids', () => {
    const r = extractPointMarkers('It is at the top right.\n[[point:board-tab|Boards]]\nAlso [[point:evil-id]] and [[point:settings-button]].');
    expect(r.message).toBe('It is at the top right.\nAlso  and .');
    expect(r.points).toEqual([{ target: 'board-tab', label: 'Boards' }]);
    expect(extractPointMarkers('no markers').points).toEqual([]);
  });
  it('asks for the marker only for questions about the app window', () => {
    expect(UI_LOCATE_REQUEST.test('where is the board?')).toBe(true);
    expect(UI_LOCATE_REQUEST.test('which button opens settings')).toBe(true);
    expect(UI_LOCATE_REQUEST.test('where is the code of the toolbar of this tab')).toBe(false);
    expect(UI_LOCATE_REQUEST.test('draw a flow chart on the board')).toBe(false);
    expect(antigravityToolLines('where is the board?')).toContain(POINT_MARKER_HINT);
    expect(needsOrbyteTools('where is the board?')).toBe(false);
    expect(needsOrbyteTools('draw a flow chart on the board')).toBe(true);
    // A direct "point at …" (seen with real agy: without the marker hint it answered that it cannot point).
    const ask = 'Point at the Board button in Orbyte’s window. Then reply in one short sentence.';
    expect(UI_LOCATE_REQUEST.test(ask)).toBe(true);
    expect(antigravityToolLines(ask)).toContain(POINT_MARKER_HINT);
    expect(needsOrbyteTools(ask)).toBe(false);
    expect(UI_LOCATE_REQUEST.test('point to the settings')).toBe(true);
    expect(UI_LOCATE_REQUEST.test('point at the bug in this function')).toBe(false);
  });
});

describe('browser sign-in popups', () => {
  it('only window.open with window features becomes a popup window; links stay tabs', () => {
    expect(isPopupRequest('new-window')).toBe(true);
    expect(isPopupRequest('foreground-tab')).toBe(false);
    expect(isPopupRequest('background-tab')).toBe(false);
    expect(popupSize('width=480,height=600,left=10')).toEqual({ width: 480, height: 600 });
    expect(popupSize('width=50,height=99999')).toEqual({ width: 320, height: 900 });
    expect(popupSize('popup')).toEqual({ width: 500, height: 640 });
  });
});
