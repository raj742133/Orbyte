import { describe, expect, it } from 'vitest';
import { revealFrame, revealLength, revealOrder, revealTiming, setPendingReveal, takePendingReveal, type RevealEl } from '../../src/renderer/src/board-reveal';
import { drawFlow } from '../../src/main/boards';

const el = (id: string, type: string, extra: Partial<RevealEl> = {}): RevealEl => ({ id, type, x: 0, y: 0, width: 100, height: 50, opacity: 100, ...extra });
const arrow = (id: string, from: string | null, to: string | null): RevealEl =>
  el(id, 'arrow', { points: [[0, 0], [100, 80]], startBinding: from ? { elementId: from } : null, endBinding: to ? { elementId: to } : null });

describe('revealOrder', () => {
  it('draws shapes, then their text, then arrows, then arrow labels', () => {
    // Document order deliberately mixed up: an arrow and its label come first.
    const els = [arrow('a1', 'b1', 'b2'), el('l1', 'text', { containerId: 'a1' }), el('t1', 'text', { containerId: 'b1' }), el('b1', 'rectangle'), el('n1', 'text'), el('b2', 'ellipse'), el('t2', 'text', { containerId: 'b2' })];
    const order = revealOrder(els, new Set());
    expect(order.map((o) => o.id)).toEqual(['b1', 'b2', 't1', 'n1', 't2', 'a1', 'l1']);
    expect(order.map((o) => o.kind)).toEqual(['shape', 'shape', 'text', 'text', 'text', 'connector', 'label']);
  });

  it('places an arrow only after both of its ends exist', () => {
    // a2 goes from b1 to a text element that only shows in the text phase; a3 is bound to a1 (an arrow).
    const els = [el('b1', 'rectangle'), arrow('a3', 'a1', 'b1'), arrow('a2', 'b1', 'n1'), arrow('a1', 'b1', 'b2'), el('n1', 'text'), el('b2', 'diamond')];
    const ids = revealOrder(els, new Set()).map((o) => o.id);
    for (const [arr, ends] of [['a1', ['b1', 'b2']], ['a2', ['b1', 'n1']], ['a3', ['a1', 'b1']]] as const) {
      for (const end of ends) expect(ids.indexOf(arr)).toBeGreaterThan(ids.indexOf(end));
    }
    expect(ids).toEqual(['b1', 'b2', 'n1', 'a2', 'a1', 'a3']);
  });

  it('never waits for an end that is already on the board, missing, or deleted', () => {
    const els = [el('old', 'rectangle'), el('gone', 'rectangle', { isDeleted: true }), arrow('a1', 'old', 'nowhere'), arrow('a2', 'gone', null), el('b1', 'rectangle')];
    const order = revealOrder(els, new Set(['old']));
    expect(order.map((o) => o.id)).toEqual(['b1', 'a1', 'a2']);
  });

  it('animates only what is new and skips deleted elements', () => {
    const els = [el('b1', 'rectangle'), el('b2', 'rectangle', { isDeleted: true }), el('b3', 'rectangle')];
    expect(revealOrder(els, new Set(['b1'])).map((o) => o.id)).toEqual(['b3']);
    expect(revealOrder(els, new Set(['b1', 'b3']))).toEqual([]);
  });

  it('places arrows bound to each other (a cycle) instead of dropping them', () => {
    const els = [arrow('a1', 'a2', null), arrow('a2', 'a1', null)];
    expect(revealOrder(els, new Set()).map((o) => o.id)).toEqual(['a1', 'a2']);
  });

  it('orders a real draw_flow board: every arrow after both boxes, every label after its container', () => {
    const board = JSON.parse(drawFlow(null, 'flowchart TD; A[Start] --> B{Ok?}; B -->|yes| C[Done]; B -->|no| A')) as { elements: RevealEl[] };
    const order = revealOrder(board.elements, new Set());
    const ids = order.map((o) => o.id);
    expect(ids.length).toBe(board.elements.length);
    const pos = (id: string) => ids.indexOf(id);
    for (const e of board.elements) {
      if (e.type === 'arrow') {
        expect(pos(e.id)).toBeGreaterThan(pos(e.startBinding!.elementId!));
        expect(pos(e.id)).toBeGreaterThan(pos(e.endBinding!.elementId!));
      }
      if (e.type === 'text' && e.containerId) expect(pos(e.id)).toBeGreaterThan(pos(e.containerId));
    }
    const firstArrow = order.findIndex((o) => o.kind === 'connector');
    expect(order.slice(0, firstArrow).every((o) => o.kind !== 'connector' && o.kind !== 'label')).toBe(true);
    expect(order.slice(firstArrow).every((o) => o.kind === 'connector' || o.kind === 'label')).toBe(true);
  });
});

describe('revealFrame', () => {
  const els = [el('keep', 'rectangle'), el('b1', 'rectangle', { x: 10, y: 10 }), el('t1', 'text', { containerId: 'b1' }), arrow('a1', 'keep', 'b1')];
  const order = revealOrder(els, new Set(['keep']));
  const t = { stagger: 100, duration: 200 };

  it('starts with only what was there, and ends with the untouched final objects in scene order', () => {
    const start = revealFrame(els, order, 0, t);
    expect(start.elements.map((e) => e.id)).toEqual(['keep']);
    expect(start.done).toBe(false);
    const end = revealFrame(els, order, revealLength(order.length, t), t);
    expect(end.done).toBe(true);
    expect(end.elements).toEqual(els);
    end.elements.forEach((e, i) => expect(e).toBe(els[i])); // the same objects: nothing is saved from a frame
    expect(end.shown).toBe(4);
  });

  it('fades and grows a shape from its centre, and draws an arrow from its start', () => {
    const mid = revealFrame(els, order, 50, t); // b1 is a quarter in
    const b1 = mid.elements.find((e) => e.id === 'b1')!;
    expect(b1.opacity).toBeGreaterThan(0);
    expect(b1.opacity).toBeLessThan(100);
    expect(b1.width).toBeLessThan(100);
    expect(b1.x + b1.width / 2).toBeCloseTo(10 + 50); // same centre
    expect(mid.elements.some((e) => e.id === 'a1')).toBe(false); // not started yet
    const late = revealFrame(els, order, 2 * 100 + 50, t); // the arrow is a quarter in
    const a1 = late.elements.find((e) => e.id === 'a1')!;
    expect(a1.points![1]![0]).toBeGreaterThan(0);
    expect(a1.points![1]![0]).toBeLessThan(100);
    expect(els[3]!.points![1]).toEqual([100, 80]); // the final element is never modified
  });

  it('times a long diagram to about two seconds of staggering', () => {
    expect(revealTiming(1).stagger).toBe(0);
    expect(revealLength(200)).toBeLessThan(200 * 28 + 400);
    expect(revealTiming(10).stagger).toBeGreaterThan(revealTiming(100).stagger);
  });
});

describe('pending reveal', () => {
  it('is taken once, only for its board, and expires', () => {
    setPendingReveal('p1', 'drawings/a.excalidraw', 1000);
    expect(takePendingReveal('p1', 'drawings/b.excalidraw', 1001)).toBeNull();
    expect(takePendingReveal('p1', undefined, 1002)).toBe('drawings/a.excalidraw');
    expect(takePendingReveal('p1', undefined, 1003)).toBeNull();
    setPendingReveal('p1', 'drawings/a.excalidraw', 1000);
    expect(takePendingReveal('p1', undefined, 1000 + 60_000)).toBeNull();
  });
});
