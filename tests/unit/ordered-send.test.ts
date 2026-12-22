import { describe, expect, it } from 'vitest';
import { orderedSender, textChunks } from '../../src/renderer/src/ordered-send';

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('orderedSender', () => {
  it('never has two requests in flight, and merges what waits', async () => {
    const got: string[] = [];
    const done: (() => void)[] = [];
    const send = orderedSender<string>(
      (s) => new Promise<void>((r) => { got.push(s); done.push(r); }),
      (a, b) => (a.length + b.length <= 4 ? a + b : null),
    );
    for (const c of 'abcdefg') send(c);
    expect(got).toEqual(['a']);
    done[0]!();
    await tick();
    expect(got).toEqual(['a', 'bcde']);
    done[1]!();
    await tick();
    expect(got).toEqual(['a', 'bcde', 'fg']);
    done[2]!();
    await tick();
    send('h');
    expect(got.at(-1)).toBe('h');
  });

  it('keeps items apart without merge, and a failure does not stop the next', async () => {
    const got: number[] = [];
    const send = orderedSender<number>(async (n) => {
      got.push(n);
      if (n === 1) throw new Error('refused');
    });
    [1, 2, 3].forEach(send);
    await tick();
    expect(got).toEqual([1, 2, 3]);
  });
});

describe('textChunks', () => {
  it('keeps every character whole', () => {
    expect(textChunks('', 4)).toEqual([]);
    expect(textChunks('abcdef', 4)).toEqual(['abcd', 'ef']);
    expect(textChunks('abc\u{1F600}d', 4)).toEqual(['abc', '\u{1F600}d']);
  });
});
