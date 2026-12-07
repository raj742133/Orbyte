// File paths in terminal output (compiler errors, stack traces, ls): "src/a.ts:12:3", "./b/c.tsx(4,2)", "C:\x\y.ts".
// Pure so it can be unit tested; the terminal turns each match into a Ctrl/Cmd+click link.
export interface PathHit {
  /** 0-based start column in the line. */
  start: number;
  /** 0-based end column, exclusive. */
  end: number;
  path: string;
  line?: number;
}

export const OPEN_PATH_EVENT = 'orbyte:open-path';
export type OpenPathDetail = { projectId: string; path: string; line?: number };

const RE = /(?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|[\\/])?(?:[\w@.+-]+[\\/])*[\w@+-][\w@.+-]*\.[A-Za-z][A-Za-z0-9]{0,7}(?:(?::(\d+)(?::\d+)?)|(?:\((\d+)(?:,\d+)?\)))?/g;

export function findPaths(text: string): PathHit[] {
  const out: PathHit[] = [];
  for (const m of text.matchAll(RE)) {
    const whole = m[0];
    const start = m.index ?? 0;
    const prev = text[start - 1];
    if (prev && /[\w/:]/.test(prev)) continue; // part of a URL or a longer token
    if (/^\w+:\/\//.test(text.slice(Math.max(0, start - 10), start + 3))) continue;
    const path = whole.replace(/(?::\d+(?::\d+)?|\(\d+(?:,\d+)?\))$/, '');
    const hasDir = /[\\/]/.test(path);
    if (!hasDir && !/\.(?:[cm]?[jt]sx?|json|md|css|html|py|rs|go|java|kt|rb|php|cs|cpp|c|h|hpp|ya?ml|toml|sh|ps1|sql|vue|svelte)$/i.test(path)) continue;
    if (/^\d+(\.\d+)+$/.test(path)) continue; // version numbers
    const n = Number(m[1] ?? m[2]);
    out.push({ start, end: start + whole.length, path, ...(n > 0 ? { line: n } : {}) });
  }
  return out;
}
