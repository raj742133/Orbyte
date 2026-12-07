import { describe, expect, it, vi } from 'vitest';
vi.mock('electron', () => ({ WebContentsView: class {}, session: {} }));
const { isAdHost } = await import('../../src/main/browser');

describe('isAdHost', () => {
  it('blocks listed ad hosts and their subdomains only', () => {
    expect(isAdHost('doubleclick.net')).toBe(true);
    expect(isAdHost('stats.g.DOUBLECLICK.net.')).toBe(true);
    expect(isAdHost('pagead2.googlesyndication.com')).toBe(true);
    expect(isAdHost('notdoubleclick.net')).toBe(false);
    expect(isAdHost('www.google.com')).toBe(false);
    expect(isAdHost('youtube.com')).toBe(false);
  });
});
