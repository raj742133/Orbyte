// Dev-server addresses a project's terminals print ("Local: http://localhost:5173/"), offered as one-click links in the Terminal
// header and on the Browser start page. Terminal output is untrusted: only addresses on this computer count, and nothing opens
// until the user clicks. Pure apart from the small in-memory store, so it can be unit tested.

export const OPEN_LOCAL_URL_EVENT = 'orbyte:open-local-url';
export type OpenLocalUrlDetail = { projectId: string; url: string };

export interface UrlHit {
  /** 0-based start column in the text. */
  start: number;
  /** 0-based end column, exclusive. */
  end: number;
  url: string;
}

// The port must be followed by a path or something that ends the address, so "localhost:3000@evil.example" never matches.
const RE = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):\d{2,5}(?:[/?#][^\s"'<>`()\]{}|]*)?(?=[\s"'<>`()\]{}|.,;]|$)/gi;
const HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The address in a form a browser can open (0.0.0.0 and [::] mean "every address"), or null when it isn't on this computer. */
export function localUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null; // port out of range, or not an address at all
  }
  if (u.hostname === '0.0.0.0' || u.hostname === '[::]') u.hostname = 'localhost';
  if (!/^https?:$/.test(u.protocol) || !HOSTS.has(u.hostname) || u.username || u.password || u.href.length > 500) return null;
  return u.href;
}

export function findLocalUrls(text: string): UrlHit[] {
  const out: UrlHit[] = [];
  for (const m of text.matchAll(RE)) {
    const raw = m[0].replace(/[.,;:!]+$/, '');
    const url = localUrl(raw);
    if (url) out.push({ start: m.index, end: m.index + raw.length, url });
  }
  return out;
}

/** Terminal output as plain text: colours and titles vanish, cursor moves become a space (they separate words). */
export const plainOutput = (s: string): string =>
  // eslint-disable-next-line no-control-regex
  s.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;:]*m/g, '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ' ');

const TAIL = 600;
/** Finds addresses in a stream whose chunks can split anywhere; one still being printed is held until it ends. */
export function urlScanner(): { push: (chunk: string) => string[]; reset: () => void } {
  let tail = '';
  return {
    push(chunk) {
      const raw = tail + chunk;
      tail = raw.slice(-TAIL);
      const text = plainOutput(raw);
      return findLocalUrls(text).filter((h) => h.end < text.length).map((h) => h.url);
    },
    reset() {
      tail = '';
    },
  };
}

/** "localhost:5173/docs" for a button; the full address stays in the tooltip. */
export const shortUrl = (url: string): string => url.replace(/^https?:\/\//, '').replace(/\/$/, '');

const MAX = 6;
const NONE: readonly string[] = [];
// project -> terminal -> addresses, newest last. `flat` caches the list per project so React sees a stable value.
const seen = new Map<string, Map<object, string[]>>();
const flat = new Map<string, readonly string[]>();
const subs = new Set<() => void>();

function changed(project: string) {
  const all = [...(seen.get(project)?.values() ?? [])].flat();
  flat.set(project, [...new Set(all)].slice(-MAX));
  subs.forEach((f) => f());
}
/** One entry per server: the first address printed for an origin stays. */
export function addLocalServers(project: string, terminal: object, urls: readonly string[]): void {
  const terms = seen.get(project) ?? new Map<object, string[]>();
  const list = terms.get(terminal) ?? [];
  const fresh = urls.filter((u, i) => ![...list, ...urls.slice(0, i)].some((v) => new URL(v).origin === new URL(u).origin));
  if (!fresh.length) return;
  terms.set(terminal, [...list, ...fresh].slice(-MAX));
  seen.set(project, terms);
  changed(project);
}
/** The terminal ended, or its running command was interrupted. */
export function clearLocalServers(project: string, terminal: object): void {
  if (seen.get(project)?.delete(terminal)) changed(project);
}
export const localServers = (project: string): readonly string[] => flat.get(project) ?? NONE;
export const subscribeLocalServers = (f: () => void): (() => void) => {
  subs.add(f);
  return () => void subs.delete(f);
};
