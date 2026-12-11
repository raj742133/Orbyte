import { describe, expect, it, vi } from 'vitest';
import { bringBackText, compactionsOf, dividerSlots, lastReplyEventId, quoteOf, sideInfo, userEventId } from '../../src/renderer/src/chat-actions';
import { turnsOf } from '../../src/renderer/src/assistant-turns';
import { isSideChat, loadForkLinks, loadSideChats, saveSideChat, withoutSideChats } from '../../src/renderer/src/forks';
import { fitBoard, fitOptions } from '../../src/renderer/src/board-reveal';

let n = 0;
const ev = (type: string, payload: object) => ({ id: `e${++n}`, type, summary: type, redactedPayloadJson: JSON.stringify(payload) });

describe('message action targets', () => {
  it('user bubble cuts at its prompt event, assistant bubble at the last reply with text', () => {
    const c = ev('task.created', { prompt: 'q' });
    const r1 = ev('model.response', { message: 'one' });
    const r2 = ev('model.response', { message: 'two' });
    const empty = ev('model.response', { message: '' });
    const [t] = turnsOf([c, r1, r2, empty]);
    expect(userEventId(t!)).toBe(c.id);
    expect(lastReplyEventId(t!)).toBe(r2.id);
    const [noReply] = turnsOf([ev('task.created', { prompt: 'q' })]);
    expect(lastReplyEventId(noReply!)).toBeNull();
  });
});

describe('compaction dividers', () => {
  it('sit where the summarized messages end (or after the last turn)', () => {
    const events = [
      ev('task.created', { prompt: 'q1' }),
      ev('model.response', { message: 'a1' }),
      ev('user.message', { prompt: 'q2' }),
      ev('context.compacted', { summary: 'S1', covered: 2, summarized: 2, auto: true }),
      ev('model.response', { message: 'a2' }),
      ev('context.compacted', { summary: 'S2', covered: 4, summarized: 2, auto: false }),
    ];
    const turns = turnsOf(events);
    const marks = compactionsOf(events);
    expect(marks.map((m) => [m.covered, m.summarized, m.auto])).toEqual([
      [2, 2, true],
      [4, 2, false],
    ]);
    const slots = dividerSlots(turns, marks);
    expect(slots.get(1)?.map((m) => m.summary)).toEqual(['S1']); // before the turn that starts at message 2
    expect(slots.get(2)?.map((m) => m.summary)).toEqual(['S2']); // after the last turn
  });
});

describe('side chats', () => {
  it('sideInfo finds the quote and where the side chat’s own turns start', () => {
    const events = [ev('task.created', { prompt: 'q1' }), ev('model.response', { message: 'a1' }), ev('fork.created', {}), ev('chat.side', { quote: 'Q' }), ev('user.message', { prompt: 'side q' })];
    expect(sideInfo(events)).toEqual({ quote: 'Q', firstOwnTurn: 1 });
    expect(turnsOf(events).slice(1).map((t) => t.asked)).toEqual(['side q']);
    expect(sideInfo([ev('task.created', { prompt: 'x' })])).toBeNull();
  });

  it('are stored, nested under the parent, and left out of the main list', () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    saveSideChat('s1', 'p1', storage);
    expect(loadSideChats(storage)).toEqual({ s1: 'p1' });
    expect(loadForkLinks(storage)).toEqual({ s1: 'p1' });
    const chats = [{ id: 'p1', title: 'Main' }, { id: 's1', title: 'Renamed' }, { id: 's2', title: 'Side chat: Main' }, { id: 'f1', title: 'Fork of Main' }];
    expect(withoutSideChats(chats, loadSideChats(storage)).map((c) => c.id)).toEqual(['p1', 'f1']);
    expect(isSideChat({ id: 'x', title: 'Side chat: y' }, {})).toBe(true);
  });

  it('Bring back makes a quoted draft (never sent) and quotes are capped', () => {
    expect(bringBackText('Line one\nLine two', 'why?')).toBe('From a side chat ("why?"):\n> Line one\n> Line two\n\n');
    expect(bringBackText('x'.repeat(2000)).length).toBeLessThan(1300);
    expect(quoteOf('y'.repeat(3000)).length).toBe(1501);
  });
});

describe('board auto-fit', () => {
  it('fits the visible elements with a margin, animated unless reduced motion; empty boards are left alone', () => {
    const scrollToContent = vi.fn();
    const api = { getSceneElements: () => [{ id: 'a' }, { id: 'b', isDeleted: true }], scrollToContent };
    expect(fitBoard(api, false)).toBe(true);
    expect(scrollToContent).toHaveBeenCalledWith([{ id: 'a' }], { fitToViewport: true, viewportZoomFactor: 0.86, animate: true, duration: 400, maxZoom: 1.5 });
    fitBoard(api, true);
    expect(scrollToContent.mock.calls[1]![1]).toMatchObject({ animate: false });
    expect(fitBoard({ getSceneElements: () => [{ id: 'z', isDeleted: true }], scrollToContent }, false)).toBe(false);
    expect(scrollToContent).toHaveBeenCalledTimes(2);
    expect(fitOptions(true).fitToViewport).toBe(true);
  });
});
