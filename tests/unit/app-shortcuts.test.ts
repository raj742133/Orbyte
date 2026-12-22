import { describe, expect, it } from 'vitest';
import { matchShortcut } from '../../src/renderer/src/app-shortcuts';

const k = (key: string, m: Partial<{ ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }> = {}) => ({ key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...m });
const win = { mac: false, inTerminal: false, inEditor: false };

describe('matchShortcut', () => {
  it('maps the app keys', () => {
    expect(matchShortcut(k('3', { ctrlKey: true }), win)).toEqual({ kind: 'project', index: 2 });
    expect(matchShortcut(k('n', { ctrlKey: true }), win)).toEqual({ kind: 'new-chat' });
    expect(matchShortcut(k('N', { ctrlKey: true, shiftKey: true }), win)).toEqual({ kind: 'new-shell' });
    expect(matchShortcut(k('ArrowUp', { ctrlKey: true, altKey: true }), win)).toEqual({ kind: 'step-chat', dir: -1 });
    expect(matchShortcut(k('F6', { shiftKey: true }), win)).toEqual({ kind: 'cycle-pane', dir: -1 });
    expect(matchShortcut(k('2', { altKey: true }), win)).toEqual({ kind: 'pane', index: 1 });
    expect(matchShortcut(k('b', { ctrlKey: true }), win)).toEqual({ kind: 'toggle-sidebar' });
  });
  it('leaves shell and editor keys alone', () => {
    expect(matchShortcut(k('b', { ctrlKey: true }), { ...win, inTerminal: true })).toBeNull();
    expect(matchShortcut(k('n', { ctrlKey: true }), { ...win, inTerminal: true })).toBeNull();
    expect(matchShortcut(k('ArrowDown', { ctrlKey: true, altKey: true }), { ...win, inEditor: true })).toBeNull();
    expect(matchShortcut(k('s', { ctrlKey: true }), win)).toBeNull();
  });
  it('cycles projects with Ctrl+Tab and opens Help with F1 (not inside the editor)', () => {
    expect(matchShortcut(k('Tab', { ctrlKey: true }), win)).toEqual({ kind: 'cycle-project', dir: 1 });
    expect(matchShortcut(k('Tab', { ctrlKey: true, shiftKey: true }), win)).toEqual({ kind: 'cycle-project', dir: -1 });
    expect(matchShortcut(k('Tab', { ctrlKey: true }), { ...win, inTerminal: true })).toEqual({ kind: 'cycle-project', dir: 1 });
    expect(matchShortcut(k('Tab', { ctrlKey: true }), { ...win, mac: true })).toEqual({ kind: 'cycle-project', dir: 1 });
    expect(matchShortcut(k('Tab'), win)).toBeNull();
    expect(matchShortcut(k('Tab', { altKey: true, ctrlKey: true }), win)).toBeNull();
    expect(matchShortcut(k('F1'), win)).toEqual({ kind: 'help' });
    expect(matchShortcut(k('F1'), { ...win, inEditor: true })).toBeNull();
  });
  it('opens Settings with Ctrl+, even from the editor or terminal', () => {
    expect(matchShortcut(k(',', { ctrlKey: true }), { ...win, inEditor: true })).toEqual({ kind: 'settings' });
    expect(matchShortcut(k(',', { ctrlKey: true }), { ...win, inTerminal: true })).toEqual({ kind: 'settings' });
    expect(matchShortcut(k(','), win)).toBeNull();
  });
  it('uses Cmd on macOS', () => {
    expect(matchShortcut(k('1', { metaKey: true }), { ...win, mac: true })).toEqual({ kind: 'project', index: 0 });
    expect(matchShortcut(k('1', { ctrlKey: true }), { ...win, mac: true })).toBeNull();
  });
});
