import { describe, expect, it, vi } from 'vitest';
import { getModePrefs, isSideArea, loadModePrefs, MODE_KEY, resetModePrefsForTest, saveModePrefs, setModePrefs, subscribeModePrefs } from '../../src/renderer/src/layout-mode';

const store = (initial?: string) => {
  const m = new Map<string, string>();
  if (initial !== undefined) m.set(MODE_KEY, initial);
  return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

describe('layout mode preferences', () => {
  it('defaults to the IDE layout with Draw as the side pane', () => {
    expect(loadModePrefs(store())).toEqual({ layout: 'ide', side: 'draw' });
  });
  it('round-trips a saved choice', () => {
    const s = store();
    saveModePrefs({ layout: 'chat', side: 'browser' }, s);
    expect(loadModePrefs(s)).toEqual({ layout: 'chat', side: 'browser' });
  });
  it('falls back on corrupt or unknown values', () => {
    expect(loadModePrefs(store('{not json'))).toEqual({ layout: 'ide', side: 'draw' });
    expect(loadModePrefs(store(JSON.stringify({ layout: 'weird', side: 'terminal' })))).toEqual({ layout: 'ide', side: 'draw' });
  });
  it('survives a store that throws', () => {
    expect(() => saveModePrefs({ layout: 'chat', side: 'notes' }, { setItem: () => { throw new Error('full'); } })).not.toThrow();
    expect(loadModePrefs({ getItem: () => { throw new Error('blocked'); } })).toEqual({ layout: 'ide', side: 'draw' });
  });
  it('knows which areas can dock', () => {
    expect(['draw', 'browser', 'notes', 'skills'].every(isSideArea)).toBe(true);
    expect(isSideArea('terminal')).toBe(false);
    expect(isSideArea('preview')).toBe(false); // the Preview view was removed; a saved 'preview' side falls back to Draw
  });
});

describe('shared layout store', () => {
  it('notifies subscribers once per change and stops after unsubscribe', () => {
    const s = store();
    vi.stubGlobal('localStorage', s);
    resetModePrefsForTest();
    let calls = 0;
    const off = subscribeModePrefs(() => void calls++);
    setModePrefs({ layout: 'chat', side: 'skills' });
    expect(getModePrefs()).toEqual({ layout: 'chat', side: 'skills' });
    expect(calls).toBe(1);
    off();
    setModePrefs({ layout: 'ide', side: 'draw' });
    expect(calls).toBe(1);
    expect(loadModePrefs(s)).toEqual({ layout: 'ide', side: 'draw' });
    resetModePrefsForTest();
    vi.unstubAllGlobals();
  });
});
