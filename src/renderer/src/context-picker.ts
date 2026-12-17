// Smart context picker: ranks the project's files against what the user is typing, so the right ones can be added to
// the request with one click (as @path mentions the agent reads itself). Signals: file names that contain a word of the
// request, files changed in git (the work in progress), and files whose text mentions a distinctive word. Pure and
// local: it ranks lists the app already has; nothing is sent anywhere until the user sends the request.

export interface Suggestion {
  path: string;
  score: number;
  why: string;
}

const STOP = new Set(
  'the a an and or but to of in on for with from by at as is are be it this that these those make add fix change update use using into out about can could should would please now then also all any some new old file files code function page app'.split(
    ' ',
  ),
);

/** Distinctive words of a request: identifiers and words of 3+ letters that are not filler. */
export function keywords(prompt: string): string[] {
  const out: string[] = [];
  for (const raw of prompt.replace(/@\S+/g, ' ').split(/[^A-Za-z0-9_$-]+/)) {
    const w = raw.replace(/^-+|-+$/g, '');
    if (w.length < 3 || STOP.has(w.toLowerCase()) || /^\d+$/.test(w)) continue;
    if (!out.some((o) => o.toLowerCase() === w.toLowerCase())) out.push(w);
  }
  return out.slice(0, 8);
}

/** camelCase / kebab / snake parts of a path, lower-cased. */
const parts = (path: string) =>
  path
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

const SKIP = /(^|\/)(node_modules|dist|build|target|\.git|coverage|out)\//;

export function rankContext(prompt: string, input: { files: readonly string[]; changed: readonly string[]; hits: readonly { path: string; word: string }[]; mentioned?: readonly string[] }, max = 5): Suggestion[] {
  const words = keywords(prompt).map((w) => w.toLowerCase());
  if (words.length === 0) return [];
  const m = new Map<string, Suggestion>();
  const add = (path: string, score: number, why: string) => {
    if (SKIP.test(path) || input.mentioned?.includes(path) || prompt.includes(`@${path}`)) return;
    const cur = m.get(path);
    if (cur) {
      cur.score += score;
      if (!cur.why.includes(why)) cur.why += `; ${why}`;
    } else m.set(path, { path, score, why });
  };
  for (const f of input.files) {
    const ps = parts(f);
    const base = parts(f.split('/').pop() ?? f);
    const hit = words.filter((w) => base.includes(w) || base.some((b) => b.length >= 4 && w.length >= 4 && (b.startsWith(w) || w.startsWith(b))));
    if (hit.length) add(f, 4 * hit.length, `name matches "${hit.join('", "')}"`);
    else {
      const dirHit = words.filter((w) => ps.includes(w));
      if (dirHit.length) add(f, dirHit.length, `folder matches "${dirHit.join('", "')}"`);
    }
  }
  for (const h of input.hits) add(h.path, 2, `mentions "${h.word}"`);
  // Changed files only count when something else already ties them to the request (a bare edit is not a match).
  for (const c of input.changed) if (m.has(c)) add(c, 2, 'changed in git');
  return [...m.values()].sort((a, b) => b.score - a.score || a.path.length - b.path.length).slice(0, max);
}
