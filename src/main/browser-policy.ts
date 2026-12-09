// Pure rules for the Browser tab (no Electron import, so they are unit-tested). The tab is a normal browser for the user's own use,
// but it is still a window onto untrusted pages: web addresses only, no embedded credentials, nothing but copy-to-clipboard granted.
const SEARCH = 'https://www.google.com/search?q=';
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export type Address = { ok: true; url: string } | { ok: false; reason: string };

/** Is this URL one a browser tab may load? http(s) only, and never with a user name or password in it. */
export function isWebUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password;
  } catch {
    return false;
  }
}

/** Sub-frames may also be blank documents (ad and player shells use them); anything else follows the main-frame rule. */
export function isAllowedFrameUrl(raw: string): boolean {
  return raw === 'about:blank' || raw === 'about:srcdoc' || isWebUrl(raw);
}

/** Turns what was typed in the address bar into a URL: a full address, a host name, or a web search. */
export function resolveAddress(input: string): Address {
  const text = input.trim();
  if (!text) return { ok: false, reason: 'Type an address or something to search for.' };
  if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[^\s/]+:\d+(\/|$)/.test(text)) {
    // A scheme was typed. Only web addresses are allowed (not javascript:, file:, data:, view-source: ...).
    return isWebUrl(text) ? { ok: true, url: new URL(text).href } : { ok: false, reason: 'Only http and https addresses are allowed, without a user name or password.' };
  }
  const hostLike = !/\s/.test(text) && (/^[^\s/?#]+\.[^\s/?#]{2,}/.test(text) || /^(localhost|\[::1\])([:/?#]|$)/i.test(text) || /^\d{1,3}(\.\d{1,3}){3}([:/?#]|$)/.test(text));
  if (hostLike) {
    const host = text.split(/[/?#]/)[0]!.replace(/:\d+$/, '').toLowerCase();
    const url = `${LOOPBACK.has(host) ? 'http' : 'https'}://${text}`;
    return isWebUrl(url) ? { ok: true, url: new URL(url).href } : { ok: false, reason: 'That is not a valid web address.' };
  }
  return { ok: true, url: SEARCH + encodeURIComponent(text) };
}

/** The only permission a web page gets: putting text on the clipboard. Camera, microphone, location, notifications, MIDI, USB, ... are refused. */
export function permissionAllowed(permission: string): boolean {
  return permission === 'clipboard-sanitized-write';
}

/** A Chrome user agent without the Electron and app tokens, so sites serve their normal pages. */
export function browserUserAgent(chromeVersion: string, platform: string = process.platform): string {
  const os = platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7' : platform === 'linux' ? 'X11; Linux x86_64' : 'Windows NT 10.0; Win64; x64';
  const major = chromeVersion.split('.')[0] ?? '0';
  return `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

/** Short text for the tab strip when a page has no title yet. */
export function tabLabel(title: string, url: string): string {
  if (title.trim()) return title.trim();
  try {
    return new URL(url).hostname || url;
  } catch {
    return url;
  }
}

export type BrowserKeyAction = 'new' | 'close' | 'reload' | 'back' | 'forward' | 'next' | 'prev' | 'address' | 'private';
/** Keys pressed while a web page has focus (the page, not Orbyte, receives them, so main catches them before the page does). */
export function browserKey(i: { type: string; key: string; control: boolean; meta: boolean; alt: boolean; shift: boolean }, mac = process.platform === 'darwin'): BrowserKeyAction | null {
  if (i.type !== 'keyDown') return null;
  const mod = mac ? i.meta : i.control;
  const k = i.key.length === 1 ? i.key.toLowerCase() : i.key;
  if (k === 'F5' && !mod) return 'reload';
  if (i.alt && !mod && k === 'ArrowLeft') return 'back';
  if (i.alt && !mod && k === 'ArrowRight') return 'forward';
  if (!mod || i.alt) return null;
  if (k === 'Tab' || k === 'PageDown' || k === 'PageUp') return (k === 'Tab' && i.shift) || k === 'PageUp' ? 'prev' : 'next';
  if (k === 'n' && i.shift) return 'private';
  if (i.shift) return null;
  return k === 't' ? 'new' : k === 'w' ? 'close' : k === 'r' ? 'reload' : k === 'l' ? 'address' : null;
}
