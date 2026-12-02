import { describe, expect, it } from 'vitest';
import { isTrustedSender } from '../../src/main/ipc/trust';

describe('isTrustedSender', () => {
  const frame = {};
  const contents = { mainFrame: frame };
  it('accepts the main window top-level frame', () => {
    expect(isTrustedSender({ sender: contents, senderFrame: frame }, contents)).toBe(true);
  });
  it('rejects subframes, other windows and a missing main window', () => {
    expect(isTrustedSender({ sender: contents, senderFrame: {} }, contents)).toBe(false);
    expect(isTrustedSender({ sender: { mainFrame: frame }, senderFrame: frame }, contents)).toBe(false);
    expect(isTrustedSender({ sender: contents, senderFrame: frame }, null)).toBe(false);
  });
});
