// Memory health meter: healthy, getting full, and over budget (with what was condensed or left out).
import { describe, expect, it } from 'vitest';
import { memoryHealth } from '../../../src/renderer/src/ContextPanel';

const pv = (over: Partial<{ parts: { name: string; chars: number }[]; dropped: string[]; blocked: string | null; text: string; budget: number }> = {}) => ({ parts: [], dropped: [], flags: [], blocked: null, text: 'x'.repeat(1000), budget: 8000, ...over });
const files = (p: number, d: number, s: number) => [
  { name: 'PROJECT.md', chars: p },
  { name: 'DECISIONS.md', chars: d },
  { name: 'STATE.md', chars: s },
];

describe('memoryHealth', () => {
  it('is healthy when everything is well inside its budget', () => {
    const h = memoryHealth(files(1000, 1000, 1000), pv());
    expect(h.level).toBe('ok');
    expect(h.rows.map((r: { name: string }) => r.name)).toEqual(['PROJECT', 'DECISIONS', 'STATE', 'Per run']);
    expect(h.rows[3]).toEqual({ name: 'Per run', chars: 1000, budget: 8000 });
  });
  it('warns when a file is over 80% of its budget', () => {
    expect(memoryHealth(files(5000, 0, 0), pv()).level).toBe('full');
  });
  it('says what was condensed or left out', () => {
    const h = memoryHealth(files(1000, 1000, 3900), pv({ parts: [{ name: 'STATE.md (condensed)', chars: 300 }], dropped: ['Handoff'] }));
    expect(h.level).toBe('over');
    expect(h.note).toContain('condensed: STATE.md');
    expect(h.note).toContain('left out: Handoff');
  });
  it('passes a block reason through', () => {
    expect(memoryHealth(files(0, 0, 0), pv({ blocked: 'Constraints are 9000 characters' })).note).toContain('Constraints are 9000');
  });
});
