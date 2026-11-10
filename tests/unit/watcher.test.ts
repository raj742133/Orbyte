import { describe, expect, it } from 'vitest';
import { isRelevant } from '../../src/main/watcher';

describe('isRelevant', () => {
  it('keeps ordinary project files and unknown changes', () => {
    expect(isRelevant('src/a.ts')).toBe(true);
    expect(isRelevant(null)).toBe(true);
  });
  it('ignores node_modules at any depth', () => {
    expect(isRelevant('node_modules/x/index.js')).toBe(false);
    expect(isRelevant(['pkg', 'node_modules', 'x'].join(String.fromCharCode(92)))).toBe(false);
  });
  it('lets only the git files that move status through', () => {
    expect(isRelevant('.git/index')).toBe(true);
    expect(isRelevant('.git/HEAD')).toBe(true);
    expect(isRelevant('.git/refs/heads/main')).toBe(true);
    expect(isRelevant('.git/objects/ab/cdef')).toBe(false);
    expect(isRelevant('.git/index.lock')).toBe(false);
  });
});
