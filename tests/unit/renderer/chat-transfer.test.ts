import { describe, expect, it } from 'vitest';
import { exportFileName, parseExport } from '../../../src/renderer/src/chat-transfer';

describe('chat transfer', () => {
  it('names the file after the chat and the day', () => {
    expect(exportFileName('Fix the cart: total!', new Date('2026-12-17T10:00:00Z'))).toBe('orbyte-chat-fix-the-cart-total-2026-12-17.json');
    expect(exportFileName('???', new Date('2026-12-17T10:00:00Z'))).toBe('orbyte-chat-chat-2026-12-17.json');
  });
  it('refuses files that are not exports', () => {
    expect(parseExport('nope')).toMatchObject({ ok: false });
    expect(parseExport('{"schemaVersion":1}')).toMatchObject({ ok: false, message: 'That file is not a chat export from Orbyte.' });
  });
});
