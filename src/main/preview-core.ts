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
  if (/^(data|blob|about):/i.test(url)) return true;
  try {
    const u = new URL(url);
    const scheme = u.protocol === 'ws:' ? 'http:' : u.protocol === 'wss:' ? 'https:' : u.protocol;
    return `${scheme}//${u.host}`.toLowerCase() === origin.toLowerCase();
  } catch {
    return false;
  }
}
