import { describe, expect, it } from 'vitest';
import { HELP_SECTIONS, searchHelp, shortcutGroups } from '../../src/renderer/src/help-content';
import { SHORTCUTS } from '../../src/renderer/src/app-shortcuts';
import { parseIntent } from '../../src/renderer/src/intent';

describe('help content', () => {
  it('has unique section ids and covers the required topics', () => {
    const ids = HELP_SECTIONS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ['start', 'layouts', 'panels', 'agents', 'review', 'boards', 'keys', 'privacy']) expect(ids).toContain(id);
  });
  it('builds the shortcut table from app-shortcuts.ts', () => {
    const rows = shortcutGroups().flatMap((g) => g.rows);
    expect(rows).toHaveLength(SHORTCUTS.length);
    expect(rows.map((r) => r.keys)).toContain('Ctrl+Tab / Ctrl+Shift+Tab');
  });
  it('searches every word, including shortcut rows and keywords', () => {
    expect(searchHelp('').length).toBe(HELP_SECTIONS.length);
    expect(searchHelp('ctrl+tab').map((s) => s.id)).toContain('keys');
    expect(searchHelp('login').map((s) => s.id)).toContain('start');
    expect(searchHelp('zzzz-nothing')).toEqual([]);
  });
  it('opens from the command bar with "help"', () => {
    expect(parseIntent('help', [], null, [])).toEqual({ kind: 'panel', panel: 'Help' });
    expect(parseIntent('go to code', [], null, [])).toEqual({ kind: 'panel', panel: 'Code' });
  });
});
