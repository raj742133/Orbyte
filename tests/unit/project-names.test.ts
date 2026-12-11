import { describe, expect, it } from 'vitest';
import { ALIASES_KEY, loadAliases, projectLabel, saveAliases, withAlias } from '../../src/renderer/src/project-names';

describe('project display names', () => {
  it('uses the alias for a folder, else the folder name, else a placeholder', () => {
    expect(projectLabel({ id: 'p1', name: 'api' }, 1, { api: 'Backend' })).toBe('Backend');
    expect(projectLabel({ id: 'p1', name: 'api' }, 1, {})).toBe('api');
    expect(projectLabel({ id: 'default', name: null }, 0, {})).toBe('No folder open');
    expect(projectLabel({ id: 'p2', name: null }, 1, {})).toBe('Project 2');
  });
  it('trims and caps a new name, and an empty or unchanged name removes the alias', () => {
    expect(withAlias({}, 'api', '  Backend  ')).toEqual({ api: 'Backend' });
    expect(withAlias({ api: 'Backend' }, 'api', '   ')).toEqual({});
    expect(withAlias({ api: 'Backend' }, 'api', 'api')).toEqual({});
    expect(withAlias({}, 'api', 'x'.repeat(100))['api']).toHaveLength(60);
  });
  it('round-trips and ignores corrupt storage', () => {
    const m = new Map<string, string>();
    const s = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
    saveAliases({ api: 'Backend' }, s);
    expect(loadAliases(s)).toEqual({ api: 'Backend' });
    m.set(ALIASES_KEY, '{nope');
    expect(loadAliases(s)).toEqual({});
    m.set(ALIASES_KEY, JSON.stringify({ a: 5, b: ' ok ', c: '' }));
    expect(loadAliases(s)).toEqual({ b: 'ok' });
    expect(() => saveAliases({}, { setItem: () => { throw new Error('full'); } })).not.toThrow();
  });
});
