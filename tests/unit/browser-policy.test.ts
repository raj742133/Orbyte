// Rules for the Browser tab: what the address bar accepts, what a page may navigate to, what a page may be granted.
import { describe, expect, it } from 'vitest';
import { browserUserAgent, isAllowedFrameUrl, isWebUrl, permissionAllowed, resolveAddress, tabLabel } from '../../src/main/browser-policy';
import { WebBounds, WebGo, WebTabAction } from '../../src/shared/schemas/web';

const url = (input: string) => {
  const r = resolveAddress(input);
  return r.ok ? r.url : `ERR:${r.reason}`;
};

describe('resolveAddress', () => {
  it('keeps full web addresses', () => {
    expect(url('https://www.youtube.com/watch?v=abc')).toBe('https://www.youtube.com/watch?v=abc');
    expect(url('http://example.com')).toBe('http://example.com/');
  });
  it('adds https to host names and http to loopback', () => {
    expect(url('amazon.in')).toBe('https://amazon.in/');
    expect(url('music.youtube.com/browse')).toBe('https://music.youtube.com/browse');
    expect(url('localhost:3000')).toBe('http://localhost:3000/');
    expect(url('127.0.0.1:5173/x')).toBe('http://127.0.0.1:5173/x');
  });
  it('searches for anything else', () => {
    expect(url('lofi hip hop')).toBe('https://www.google.com/search?q=lofi%20hip%20hop');
    expect(url('weather')).toBe('https://www.google.com/search?q=weather');
    expect(url('what is 1.5 times 2')).toContain('google.com/search?q=');
  });
  it('refuses every non-web scheme', () => {
    for (const bad of ['javascript:alert(1)', 'file:///C:/Windows/win.ini', 'data:text/html,<b>x</b>', 'view-source:https://a.com', 'chrome://settings', 'about:blank', 'ftp://a.com', 'blob:https://a.com/x']) {
      expect(url(bad)).toMatch(/^ERR:/);
    }
  });
  it('refuses credentials in the address', () => {
    expect(url('https://user:pw@example.com')).toMatch(/^ERR:/);
  });
  it('asks for input when empty', () => {
    expect(url('   ')).toMatch(/^ERR:/);
  });
});

describe('navigation rules', () => {
  it('main frames: http(s) only', () => {
    expect(isWebUrl('https://a.com/x')).toBe(true);
    expect(isWebUrl('file:///x')).toBe(false);
    expect(isWebUrl('intent://x#Intent;end')).toBe(false);
    expect(isWebUrl('https://u:p@a.com')).toBe(false);
    expect(isWebUrl('not a url')).toBe(false);
  });
  it('sub-frames may also be blank documents', () => {
    expect(isAllowedFrameUrl('about:blank')).toBe(true);
    expect(isAllowedFrameUrl('about:srcdoc')).toBe(true);
    expect(isAllowedFrameUrl('data:text/html,x')).toBe(false);
    expect(isAllowedFrameUrl('javascript:1')).toBe(false);
  });
});

describe('permissions', () => {
  it('grants only clipboard write', () => {
    expect(permissionAllowed('clipboard-sanitized-write')).toBe(true);
    for (const p of ['media', 'geolocation', 'notifications', 'midi', 'clipboard-read', 'fullscreen', 'openExternal', 'usb', 'hid', 'serial']) expect(permissionAllowed(p)).toBe(false);
  });
});

describe('browserUserAgent', () => {
  it('looks like Chrome and carries no app or Electron token', () => {
    const ua = browserUserAgent('142.0.7444.59', 'win32');
    expect(ua).toContain('Chrome/142.0.0.0');
    expect(ua).toContain('Windows NT 10.0');
    expect(ua).not.toMatch(/Electron|Orbyte/i);
  });
});

describe('tabLabel', () => {
  it('uses the title, else the host', () => {
    expect(tabLabel(' Home ', 'https://a.com')).toBe('Home');
    expect(tabLabel('', 'https://www.a.com/x')).toBe('www.a.com');
  });
});

describe('web schemas', () => {
  it('accept sane input and reject extras', () => {
    expect(WebGo.safeParse({ input: 'youtube.com' }).success).toBe(true);
    expect(WebGo.safeParse({ input: '' }).success).toBe(false);
    expect(WebGo.safeParse({ input: 'a', extra: 1 }).success).toBe(false);
    expect(WebTabAction.safeParse({ action: 'close', id: 3 }).success).toBe(true);
    expect(WebTabAction.safeParse({ action: 'eval' }).success).toBe(false);
    expect(WebBounds.safeParse({ x: 0, y: 40, width: 800, height: 600, visible: true }).success).toBe(true);
    expect(WebBounds.safeParse({ x: -1, y: 0, width: 1, height: 1, visible: true }).success).toBe(false);
  });
});

describe('browserKey', () => {
  it('maps the usual browser keys and ignores the rest', async () => {
    const { browserKey } = await import('../../src/main/browser-policy');
    const k = (key: string, m: Partial<{ control: boolean; meta: boolean; alt: boolean; shift: boolean }> = {}) => ({ type: 'keyDown', key, control: false, meta: false, alt: false, shift: false, ...m });
    expect(browserKey(k('t', { control: true }), false)).toBe('new');
    expect(browserKey(k('W', { control: true }), false)).toBe('close');
    expect(browserKey(k('Tab', { control: true, shift: true }), false)).toBe('prev');
    expect(browserKey(k('ArrowLeft', { alt: true }), false)).toBe('back');
    expect(browserKey(k('l', { meta: true }), true)).toBe('address');
    expect(browserKey(k('c', { control: true }), false)).toBeNull();
    expect(browserKey({ ...k('t', { control: true }), type: 'keyUp' }, false)).toBeNull();
  });
});
