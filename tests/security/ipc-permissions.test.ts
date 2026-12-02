// Pins which channels safe mode blocks. A 'read' channel that changes state must be listed here on purpose.
import { describe, expect, it } from 'vitest';
import { CONTRACT } from '../../src/shared/ipc/contract';
import { BrowserReadRequest } from '../../src/shared/schemas/browser';
import { ChromeGo } from '../../src/shared/schemas/chrome';
import { PreviewGo, PreviewOpen } from '../../src/shared/schemas/preview';
import { WriteRequest } from '../../src/shared/schemas/workspace';

/** Read-labelled channels that still change runtime state. Stopping things and view-only tweaks stay allowed in safe mode. */
const STATE_CHANGING_READ = new Set([
  'terminal:resize', 'terminal:kill', 'tasks:cancel', 'missions:cancel', // stopping work must always be possible
  'preview:stop', 'preview:device', 'preview:tab', 'preview:zoom', 'preview:devtools', 'preview:fullscreen', 'preview:nav',
  'preview:go', // address bar: main validates it against the verified dev-server origin, so it cannot reach a new target
]);

describe('IPC permissions', () => {
  it('blocks the channel that opens a new target in safe mode', () => {
    expect(CONTRACT['preview:open'].permission).toBe('write');
  });
  it('only the documented read channels carry a stop/view verb', () => {
    const verbs = /^(terminal|tasks|missions|preview):(resize|kill|cancel|stop|device|tab|zoom|devtools|fullscreen|nav|go|open)$/;
    const found = Object.entries(CONTRACT).filter(([c, e]) => e.permission === 'read' && verbs.test(c)).map(([c]) => c);
    for (const c of found) expect(STATE_CHANGING_READ.has(c), `${c} is read-labelled but not on the allow-list`).toBe(true);
  });
});

describe('URL and size schemas', () => {
  const bad = ['javascript:alert(1)', ' JavaScript:alert(1)', 'data:text/html,<b>x', 'file:///c:/x', 'vbscript:x', 'blob:https://a/b', 'about:blank', 'chrome://settings', 'view-source:https://a'];
  it.each(bad)('refuses %s', (url) => {
    expect(BrowserReadRequest.safeParse({ url }).success).toBe(false);
    expect(PreviewGo.safeParse({ url }).success).toBe(false);
    expect(PreviewOpen.safeParse({ url }).success).toBe(false);
  });
  it('still accepts address-bar input', () => {
    for (const url of ['https://example.com', 'http://localhost:3000', 'localhost:5173', 'example.com/path']) {
      expect(PreviewGo.safeParse({ url }).success).toBe(true);
    }
  });
  it('bounds file content per field', () => {
    const base = { path: 'a.txt', expectedHash: null };
    expect(WriteRequest.safeParse({ ...base, content: 'x'.repeat(1_000_001) }).success).toBe(false);
    expect(WriteRequest.safeParse({ ...base, content: 'x'.repeat(1000) }).success).toBe(true);
  });
  it('refuses dangerous schemes in chrome go', () => {
    expect(ChromeGo.safeParse({ url: 'javascript:1' }).success).toBe(false);
    expect(ChromeGo.safeParse({ url: 'https://a.dev' }).success).toBe(true);
  });
});
