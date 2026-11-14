import { describe, expect, it } from 'vitest';
import { conversationOf } from '../../src/main/agent/tasks';

const ev = (type: string, payload: object, summary = '') => ({ type, summary, redactedPayloadJson: JSON.stringify(payload) });

describe('conversationOf', () => {
  it('lists prompts, replies and the files that were changed (and not the ones undone)', () => {
    const out = conversationOf([
      ev('task.created', { prompt: 'add a button' }),
      ev('model.response', { message: 'done' }),
      ev('patch.applied', {}, 'Applied src/a.ts'),
      ev('patch.applied', {}, 'Applied src/b.ts'),
      ev('task.undone', { path: 'src/b.ts' }, 'Reverted src/b.ts'),
    ]);
    expect(out).toEqual(['Earlier, the user asked: add a button', 'Earlier, you replied: done', 'Earlier, these files were changed in this chat: src/a.ts']);
  });

  it('keeps the newest turns and outlines the older ones instead of dropping them', () => {
    const big = 'x'.repeat(5000);
    const events = Array.from({ length: 6 }, (_, i) => ev('task.created', { prompt: `q${i} ${big}` }));
    const out = conversationOf(events);
    expect(out[0]).toMatch(/^Outline of \d+ older message\(s\)/);
    expect(out[0]).toContain('asked: q0');
    expect(out.at(-1)).toContain('q5');
    expect(out.join('').length).toBeLessThan(16_000);
  });

  it('includes rejected changes and skills used', () => {
    const out = conversationOf([
      ev('task.created', { prompt: 'x' }),
      ev('skills.used', { names: ['a', 'b'] }),
      ev('approval.rejected', {}, 'Rejected src/c.ts'),
    ]);
    expect(out).toEqual(['Earlier, the user asked: x', 'Earlier, the user rejected changes to: src/c.ts', 'Earlier, these skills were used: a, b']);
  });

  it('adds nothing extra for a short chat', () => {
    expect(conversationOf([ev('task.created', { prompt: 'hi' })])).toEqual(['Earlier, the user asked: hi']);
  });
});
