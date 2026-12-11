// @vitest-environment jsdom
// Project colours: palette-only, persisted by folder name in localStorage, shared by the IDE tabs and the Agent sidebar;
// a project without its own colour shows its sidebar group's colour.
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { COLOR_KEY, colorOf, getProjectColors, loadColors, PROJECT_COLORS, sanitizeColors, setProjectColor, withColor } from '../../../src/renderer/src/project-colors';
import { updateSideLayout } from '../../../src/renderer/src/sidebar-layout';
import { ProjectTabs } from '../../../src/renderer/src/ProjectTabs';

afterEach(() => {
  cleanup();
  for (const k of Object.keys(getProjectColors())) setProjectColor(k, null);
  updateSideLayout(() => ({ groups: [], groupOf: {}, order: [], chatOrder: {}, closed: [] }));
});

describe('project colours', () => {
  it('keeps only palette colours (no arbitrary CSS from storage)', () => {
    expect(sanitizeColors({ a: PROJECT_COLORS[0], b: 'red;background:url(x)', c: 5, '': PROJECT_COLORS[1] })).toEqual({ a: PROJECT_COLORS[0] });
    expect(sanitizeColors(['x'])).toEqual({});
    expect(withColor({ a: PROJECT_COLORS[0] }, 'a', null)).toEqual({});
    expect(withColor({}, 'a', '#000000')).toEqual({});
    expect(loadColors({ getItem: () => 'not json' })).toEqual({});
  });

  it('persists to localStorage and falls back to the group colour', () => {
    setProjectColor('orbyte', PROJECT_COLORS[2]);
    expect(JSON.parse(localStorage.getItem(COLOR_KEY)!)).toEqual({ orbyte: PROJECT_COLORS[2] });
    expect(loadColors()).toEqual({ orbyte: PROJECT_COLORS[2] });
    expect(colorOf('orbyte')).toBe(PROJECT_COLORS[2]);
    updateSideLayout((l) => ({ ...l, groups: [{ id: 'g1', name: 'Work', color: PROJECT_COLORS[4] }], groupOf: { api: 'g1' } }));
    expect(colorOf('api')).toBe(PROJECT_COLORS[4]);
    expect(colorOf('other')).toBeUndefined();
    expect(colorOf(null)).toBeUndefined();
  });

  it('the IDE project tabs show the colour and set it from the right-click menu', () => {
    const list = [
      { id: 'default', name: 'orbyte', agents: 0 },
      { id: 'p2', name: 'api', agents: 0 },
    ] as never;
    render(<ProjectTabs list={list} current="default" onSelect={() => undefined} onAdd={() => undefined} onClose={() => undefined} />);
    const tab = screen.getByTestId('project-tab-p2');
    expect(tab.hasAttribute('data-colored')).toBe(false);
    fireEvent.contextMenu(tab, { clientX: 10, clientY: 10 });
    fireEvent.click(screen.getByRole('menuitemradio', { name: `Colour ${PROJECT_COLORS[1]}` }));
    expect(getProjectColors()).toEqual({ api: PROJECT_COLORS[1] });
    expect(screen.getByTestId('project-tab-p2').hasAttribute('data-colored')).toBe(true);
    expect(screen.getByTestId('project-tab-p2').getAttribute('style')).toContain(PROJECT_COLORS[1]);
    expect(screen.queryByRole('menu')).toBeNull();
  });
});
