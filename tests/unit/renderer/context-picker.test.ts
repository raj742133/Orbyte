import { describe, expect, it } from 'vitest';
import { keywords, rankContext } from '../../../src/renderer/src/context-picker';

describe('context picker', () => {
  it('keeps the distinctive words', () => {
    expect(keywords('fix the discount rounding in the cartTotal @src/a.ts')).toEqual(['discount', 'rounding', 'cartTotal']);
  });
  it('ranks name matches first, adds text hits and boosts changed files', () => {
    const s = rankContext('make the cart discount round once', {
      files: ['src/cart.ts', 'src/discount-rules.ts', 'src/ui/Header.tsx', 'node_modules/cart/index.js', 'tests/cart.test.ts'],
      changed: ['src/cart.ts', 'src/ui/Header.tsx'],
      hits: [{ path: 'src/checkout.ts', word: 'discount' }],
    });
    expect(s.map((x) => x.path)).toEqual(['src/cart.ts', 'tests/cart.test.ts', 'src/discount-rules.ts', 'src/checkout.ts']);
    expect(s[0]!.why).toContain('changed in git');
  });
  it('leaves out files already mentioned and suggests nothing for filler', () => {
    expect(rankContext('update @src/cart.ts cart', { files: ['src/cart.ts'], changed: [], hits: [] })).toEqual([]);
    expect(rankContext('please fix it', { files: ['src/cart.ts'], changed: [], hits: [] })).toEqual([]);
  });
});
