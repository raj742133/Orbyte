// Copilot extension: the prompt sent for Alt+\, cleaning the reply, and one request at a time.
import { describe, expect, it } from 'vitest';
import { buildCompletionPrompt, cleanCompletion, createInlineCompleter } from '../../src/main/inline-complete';

describe('inline completion', () => {
  it('marks the cursor and bounds the context', () => {
    const p = buildCompletionPrompt('src/a.ts', 'x'.repeat(10_000) + 'const a = ', ';\n'.repeat(5000));
    expect(p).toContain('File: src/a.ts');
    expect(p).toContain('const a = <CURSOR>;');
    expect(p.length).toBeLessThan(12_000);
  });
  it('strips fences and a repeated line prefix', () => {
    expect(cleanCompletion('```ts\n1 + 2;\n```', 'const a = ')).toBe('1 + 2;');
    expect(cleanCompletion('  const a = 1 + 2;', '\n  const a = ')).toBe('1 + 2;');
    expect(cleanCompletion(42, '')).toBe('');
  });
  it('returns the final message and cancels an earlier request', async () => {
    const c = createInlineCompleter();
    const slow = c.complete(async () => ({ next: ({ signal }) => new Promise((res) => signal.addEventListener('abort', () => res({ type: 'final', message: 'Cancelled' }))) }), 'a.ts', 'x', '');
    const fast = c.complete(async () => ({ next: async () => ({ type: 'final', message: 'done()' }) }), 'a.ts', 'x', '');
    expect(await slow).toEqual({ text: '', cancelled: true });
    expect(await fast).toEqual({ text: 'done()', cancelled: false });
  });
});
