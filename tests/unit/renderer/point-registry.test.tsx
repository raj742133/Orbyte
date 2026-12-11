// @vitest-environment jsdom
// Pointer target registry: fixed ids -> data-point selectors with fallbacks, first visible element wins, arrow placement.
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { arrowPlacement, boxesOverlap, POINT_SELECTORS, pointerCovers, resolveTarget, selectorsFor } from '../../../src/renderer/src/point-registry';
import { POINT_TARGET_IDS } from '../../../src/shared/schemas/point';

afterEach(cleanup);

describe('pointer target registry', () => {
  it('every registry id has selectors; unknown ids and odd chat ids give none', () => {
    for (const id of POINT_TARGET_IDS) expect(POINT_SELECTORS[id].length, id).toBeGreaterThan(0);
    expect(selectorsFor('board-tab')[0]).toBe('[data-point="board-tab"]');
    expect(selectorsFor('skills-tab')).toContain('[data-point="more-views"]');
    expect(selectorsFor('session:abc-1')[0]).toBe('[data-point="session-row"][data-task="abc-1"]');
    expect(selectorsFor('session:a"]div')).toEqual([]);
    expect(selectorsFor('body')).toEqual([]);
    expect(selectorsFor('__proto__')).toEqual([]);
  });
  it('resolves the first visible element, falling back in order (Skills folded into More)', () => {
    const { container } = render(
      <div>
        <button type="button" data-point="board-tab" data-hidden-in-test="">hidden project</button>
        <button type="button" data-point="board-tab" id="shown">Board</button>
        <button type="button" data-point="more-views" id="more">More</button>
        <button type="button" data-point="session-row" data-task="t1" data-hidden-in-test="">row</button>
        <span data-point="status-line" id="line" />
      </div>,
    );
    const shown = (el: Element) => !el.hasAttribute('data-hidden-in-test');
    expect(resolveTarget('board-tab', container, shown)?.id).toBe('shown');
    expect(resolveTarget('skills-tab', container, shown)?.id).toBe('more');
    expect(resolveTarget('session:t1', container, shown)?.id).toBe('line'); // row not visible, no chip: the status line
    expect(resolveTarget('settings-button', container, shown)).toBeNull();
    expect(resolveTarget('not-an-id', container, () => true)).toBeNull();
  });
  it('the arrow goes on the side with room and its tip sits just outside the ring', () => {
    const view = { width: 1200, height: 800 };
    expect(arrowPlacement({ left: 10, top: 300, width: 40, height: 40 }, view)).toEqual({ side: 'right', tipX: 60, tipY: 320 });
    expect(arrowPlacement({ left: 1140, top: 20, width: 50, height: 30 }, view).side).toBe('bottom'); // title-bar button
    expect(arrowPlacement({ left: 600, top: 760, width: 40, height: 30 }, view)).toEqual({ side: 'top', tipX: 620, tipY: 750 }); // dock button
    expect(arrowPlacement({ left: 1150, top: 300, width: 40, height: 40 }, view).side).toBe('left'); // right rail
    expect(arrowPlacement({ left: 500, top: 300, width: 100, height: 40 }, view).side).toBe('right');
    expect(arrowPlacement({ left: 0, top: 10, width: 1200, height: 30 }, view)).toEqual({ side: 'bottom', tipX: 600, tipY: 50 });
    expect(arrowPlacement({ left: 0, top: 760, width: 1200, height: 30 }, view).side).toBe('top');
  });
});

describe('pointer over the Browser tab page (native view)', () => {
  const at = (el: Element, b: { left: number; top: number; width: number; height: number }) => {
    el.getBoundingClientRect = () => ({ ...b, x: b.left, y: b.top, right: b.left + b.width, bottom: b.top + b.height, toJSON: () => b }) as DOMRect;
  };
  it('boxesOverlap: shared area only, touching edges do not count', () => {
    const a = { left: 0, top: 0, width: 100, height: 100 };
    expect(boxesOverlap(a, { left: 50, top: 50, width: 100, height: 100 })).toBe(true);
    expect(boxesOverlap(a, { left: 100, top: 0, width: 50, height: 50 })).toBe(false);
    expect(boxesOverlap(a, { left: 200, top: 200, width: 10, height: 10 })).toBe(false);
  });
  it('pointerCovers: true when the ring, arrow or label crosses the page area, false otherwise or with no pointer', () => {
    const page = { left: 300, top: 100, width: 600, height: 500 };
    const { container } = render(
      <div className="pointer-layer">
        <div data-pointer-part="ring" id="ring" />
        <div data-pointer-part="arrow" id="arrow" />
      </div>,
    );
    const ring = container.querySelector('#ring')!;
    const arrow = container.querySelector('#arrow')!;
    at(ring, { left: 10, top: 10, width: 40, height: 40 });
    at(arrow, { left: 60, top: 20, width: 56, height: 24 });
    expect(pointerCovers(page, container)).toBe(false); // ring and arrow both left of the page
    at(arrow, { left: 290, top: 20, width: 56, height: 24 });
    expect(pointerCovers(page, container)).toBe(false); // above the page
    at(arrow, { left: 290, top: 120, width: 56, height: 24 });
    expect(pointerCovers(page, container)).toBe(true); // the arrow reaches into the page
    at(arrow, { left: 60, top: 20, width: 56, height: 24 });
    at(ring, { left: 500, top: 300, width: 40, height: 40 });
    expect(pointerCovers(page, container)).toBe(true); // the target itself sits where the page is drawn
    expect(pointerCovers({ ...page, width: 0 }, container)).toBe(false); // no page on screen
    cleanup();
    expect(pointerCovers(page)).toBe(false); // no pointer at all
  });
});
