// Pure helpers for Live Preview (Phase 6): find the dev server's URL, verify who listens on the port, keep
// bounded diagnostics. Everything here treats dev-server output and page output as untrusted text.

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const LOCAL_URL = /(https?):\/\/(localhost|127\.0\.0\.1|\[::1\]):(\d{2,5})(?![\d])/i;

export interface LocalTarget {
  origin: string;
  host: string;
  port: number;
}

/** The first loopback http(s) origin printed on a line, or null. Only localhost, 127.0.0.1 and [::1] qualify. */
export function extractLocalTarget(line: string): LocalTarget | null {
  const m = LOCAL_URL.exec(line.replace(ANSI, ''));
  if (!m) return null;
  const port = Number(m[3]);
  if (port < 1 || port > 65535) return null;
  const host = m[2]!.toLowerCase();
  return { origin: `${m[1]!.toLowerCase()}://${host}:${port}`, host, port };
}

export interface Listener {
  address: string;
  port: number;
  pid: number;
}

/** Listening TCP sockets from Windows `netstat -ano -p TCP` output. */
export function parseNetstat(out: string): Listener[] {
  const res: Listener[] = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line);
    if (m) res.push({ address: m[1]!.replace(/^\[|\]$/g, ''), port: Number(m[2]), pid: Number(m[3]) });
  }
  return res;
}

export type Ownership =
  | { ok: true; exposed: boolean }
  | { ok: false; reason: string };

const LOOPBACK = new Set(['127.0.0.1', '::1']);

/**
 * The preview may load a port only when a listener on it belongs to the spawned process tree.
 * `exposed` is true when it also listens beyond loopback (reachable from the network).
 */
export function checkOwnership(listeners: readonly Listener[], port: number, tree: ReadonlySet<number>): Ownership {
  const onPort = listeners.filter((l) => l.port === port);
  if (onPort.length === 0) return { ok: false, reason: `Nothing is listening on port ${port} yet` };
  const mine = onPort.filter((l) => tree.has(l.pid));
  if (mine.length === 0) return { ok: false, reason: `Port ${port} is held by a process Orbyte did not start` };
  return { ok: true, exposed: mine.some((l) => !LOOPBACK.has(l.address)) };
}

export type DiagKind = 'console' | 'error' | 'load-failed' | 'crashed' | 'server' | 'blocked';
export interface Diag {
  at: number;
  kind: DiagKind;
  text: string;
}

/** Fixed-size ring of redacted, length-capped entries. */
export function createDiagBuffer(redact: (s: string) => string, max = 200, maxText = 500) {
  const items: Diag[] = [];
  let dropped = 0;
  return {
    push(kind: DiagKind, text: string, at = Date.now()) {
      items.push({ at, kind, text: redact(String(text).replace(ANSI, '')).slice(0, maxText) });
      if (items.length > max) {
        items.shift();
        dropped++;
      }
    },
    snapshot: () => ({ items: items.slice(), dropped }),
    clear() {
      items.length = 0;
      dropped = 0;
    },
  };
}

/** True for a request URL the isolated preview may load: its own origin (http/ws), or inline data/blob. */
export function isAllowedRequest(url: string, origin: string): boolean {
  // devtools: is the built-in DevTools frontend, which loads through the inspected page's session.
  if (/^(data|blob|about|devtools):/i.test(url)) return true;
  try {
    const u = new URL(url);
    const scheme = u.protocol === 'ws:' ? 'http:' : u.protocol === 'wss:' ? 'https:' : u.protocol;
    return `${scheme}//${u.host}`.toLowerCase() === origin.toLowerCase();
  } catch {
    return false;
  }
}

export const MAX_TABS = 8;
export const ZOOM_MIN = 0.5;
export const ZOOM_MAX = 3;

/** Next zoom factor: 10% steps, clamped, rounded so repeated steps do not drift (1.1 + 0.1 !== 1.2 in floats). */
export function nextZoom(current: number, action: 'in' | 'out' | 'reset'): number {
  if (action === 'reset') return 1;
  const n = Math.round((current + (action === 'in' ? 0.1 : -0.1)) * 10) / 10;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, n));
}

/** The path+query+hash of a tab URL, to re-open the same page after the dev server (and its port) restarts. */
export function savedPath(url: string, origin: string): string | null {
  const r = resolveAddress(url, origin);
  if (!r.ok) return null;
  const u = new URL(r.url);
  return u.pathname + u.search + u.hash;
}

export type Address = { ok: true; url: string } | { ok: false; message: string };

/**
 * The address bar accepts only a page on the already-verified dev-server origin: either an absolute URL with exactly
 * that origin or a path ("/x", "?q", "#h") resolved against it. Anything else, including credentials in the URL,
 * other ports, other hosts and other schemes, is rejected with a message the user can act on.
 */
export function resolveAddress(input: string, origin: string): Address {
  const text = input.trim();
  if (!text) return { ok: false, message: 'Enter a URL or a path on the dev server.' };
  if (text.length > 2048) return { ok: false, message: 'That address is too long.' };
  let u: URL;
  try {
    u = /^[/?#]/.test(text) ? new URL(text, origin) : new URL(text);
  } catch {
    return { ok: false, message: `Not a valid address. Use a path like /about or a full ${origin} URL.` };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, message: 'Only http and https pages on the dev server can be opened.' };
  if (u.username || u.password) return { ok: false, message: 'Addresses with a username or password are not allowed.' };
  if (`${u.protocol}//${u.host}`.toLowerCase() !== origin.toLowerCase()) return { ok: false, message: `Only pages on ${origin} can be opened in the preview.` };
  return { ok: true, url: u.href };
}

export type LoopbackOrigin = { ok: true; target: LocalTarget; url: string } | { ok: false; message: string };

/** A user-typed server to attach to: http(s) on localhost, 127.0.0.1 or [::1], any port, no credentials. */
export function parseLoopbackOrigin(input: string): LoopbackOrigin {
  let text = input.trim();
  if (!text) return { ok: false, message: 'Enter a localhost address, for example localhost:5173.' };
  if (text.length > 2048) return { ok: false, message: 'That address is too long.' };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `http://${text}`;
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return { ok: false, message: 'Not a valid address. Use something like localhost:5173.' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, message: 'Only http and https addresses can be opened.' };
  if (u.username || u.password) return { ok: false, message: 'Addresses with a username or password are not allowed.' };
  if (!['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return { ok: false, message: 'Only this computer (localhost, 127.0.0.1 or [::1]) can be opened here.' };
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  return { ok: true, url: u.href, target: { origin: u.origin, host: u.hostname, port } };
}
