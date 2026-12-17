import { beforeEach, describe, expect, it } from 'vitest';
import { clearProblems, noteProblem, recentProblems } from '../../../src/renderer/src/diagnostics';

describe('window problem log', () => {
  beforeEach(() => clearProblems());
  it('keeps the newest 50 short lines with a timestamp', () => {
    for (let i = 0; i < 60; i++) noteProblem(`Error: n${i}`, new Date(Date.UTC(2026, 0, 1)));
    const l = recentProblems();
    expect(l).toHaveLength(50);
    expect(l[0]).toBe('2026-01-01T00:00:00.000Z Error: n10');
    expect(l.at(-1)).toContain('Error: n59');
  });
  it('flattens whitespace and trims long lines', () => {
    noteProblem(`a\n\n  b ${'x'.repeat(900)}`);
    const [line] = recentProblems();
    expect(line!.length).toBeLessThanOrEqual(500);
    expect(line).toContain(' a b x');
  });
});
