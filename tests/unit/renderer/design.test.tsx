import { describe, expect, it } from 'vitest';
import { DEFAULT_DESIGN, DESIGNS, DESIGN_LABELS, designFromName } from '../../../src/renderer/src/design';

describe('designs', () => {
  it('defaults to Bento, shown first as "Orbyte"; the other names are not product names', () => {
    expect(DEFAULT_DESIGN).toBe('bento');
    expect(DESIGNS[0]).toBe('bento');
    expect(DESIGNS.map((d) => DESIGN_LABELS[d])).toEqual(['Orbyte', 'Mono', 'Slate', 'Aurora']);
  });
  it('keeps the stored keys and also accepts the shown names', () => {
    expect([...DESIGNS].sort()).toEqual(['bento', 'drift', 'glass', 'warp']);
    expect(designFromName('warp')).toBe('warp');
    expect(designFromName('Orbyte')).toBe('bento');
    expect(designFromName(' aurora ')).toBe('glass');
    expect(designFromName('neon')).toBeNull();
  });
});
