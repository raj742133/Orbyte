// @vitest-environment jsdom
// Pointer target registry: fixed ids -> data-point selectors with fallbacks, first visible element wins, arrow placement.
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { arrowPlacement, POINT_SELECTORS, resolveTarget, selectorsFor } from '../../../src/renderer/src/point-registry';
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
