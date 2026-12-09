// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  localStorage.clear();
  vi.resetModules();
});

describe('designs', () => {
  it('Orbyte is the only design', async () => {
    const { DEFAULT_DESIGN, DESIGNS, DESIGN_LABELS, designFromName } = await import('../../../src/renderer/src/design');
    expect(DEFAULT_DESIGN).toBe('bento');
    expect([...DESIGNS]).toEqual(['bento']);
    expect(DESIGNS.map((d) => DESIGN_LABELS[d])).toEqual(['Orbyte']);
    expect(designFromName('Orbyte')).toBe('bento');
    expect(designFromName('bento')).toBe('bento');
    expect(designFromName('warp')).toBeNull();
    expect(designFromName(' aurora ')).toBeNull();
  });
  it.each(['warp', 'drift', 'glass', 'bogus'])('migrates a stored "%s" design to Orbyte', async (old) => {
    localStorage.setItem('orbyte:design', old);
    localStorage.setItem('orbyte:glass', '1');
    const { getDesign, applyDesign } = await import('../../../src/renderer/src/design');
    expect(getDesign()).toBe('bento');
    expect(localStorage.getItem('orbyte:design')).toBe('bento');
    expect(localStorage.getItem('orbyte:glass')).toBeNull();
    const root = document.createElement('div');
    applyDesign(undefined, root);
    expect(root.dataset['design']).toBe('bento');
  });
});
