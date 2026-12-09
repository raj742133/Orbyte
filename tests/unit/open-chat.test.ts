import { describe, expect, it } from 'vitest';
import { chatPaths, getOpenChat, setOpenChat } from '../../src/renderer/src/open-chat';

describe('open chat scope', () => {
  it('collects applied patch paths and direct edits', () => {
    const exp = {
      artifacts: [{ path: 'a.ts', state: 'applied' }, { path: 'b.ts', state: 'rejected' }],
      events: [{ type: 'agent.direct-edit', redactedPayloadJson: JSON.stringify({ paths: ['c.ts', 'a.ts'] }) }, { type: 'agent.direct-edit', redactedPayloadJson: 'x' }],
    };
    expect(chatPaths(exp).sort()).toEqual(['a.ts', 'c.ts']);
  });
  it('tracks the open chat per project', () => {
    setOpenChat('p1', 't1');
    expect(getOpenChat('p1')).toBe('t1');
    expect(getOpenChat('p2')).toBeNull();
  });
});
