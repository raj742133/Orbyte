// Per-turn routing for plain chats: Claude Code by default, Antigravity for frontend-only work.
// Pure functions, no I/O. Inputs are untrusted (prompt text, recorded paths); the result only picks between two
// providers the user already connected and opted in to, and the caller records why.

export type RouteKind = 'claude-code' | 'agent-cli';
export interface RouteDecision {
  kind: RouteKind;
  reason: string;
  /** Files that decided the route (at most 5, for display). */
  matched: string[];
}

export const DEFAULT_FRONTEND_PATTERNS: readonly string[] = ['src/renderer/**', '**/*.tsx', '**/*.jsx', '**/*.css', '**/*.scss', '**/*.html'];

const norm = (p: string) => p.trim().split('\\').join('/').replace(/^\.\//, '').replace(/^\/+/, '');

/** Glob subset: `**` (any depth, also zero dirs), `*` (within one segment), `?`. Everything else is literal. */
export function globToRegExp(glob: string): RegExp {
  const g = norm(glob);
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === '*') {
      if (g[i + 1] === '*') {
        const slash = g[i + 2] === '/';
        re += slash ? '(?:.*/)?' : '.*';
        i += slash ? 2 : 1;
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

export function matchesAny(path: string, patterns: readonly string[]): boolean {
  const p = norm(path);
  return patterns.some((g) => globToRegExp(g).test(p));
}

/** File paths named in a prompt: `@path` mentions and bare tokens that look like a relative path with an extension. */
export function mentionedPaths(prompt: string): string[] {
  const out = new Set<string>();
  for (const m of prompt.matchAll(/(?:^|[\s(`'"])@?((?:[\w@.-]+\/)*[\w@.-]+\.[A-Za-z][A-Za-z0-9]{0,7})(?=$|[\s)`'",:;!?]|\.(?:\s|$))/g)) {
    const p = norm(m[1]!);
    if (p.includes('..') || /^v?\d+(\.\d+)+$/i.test(p) || /^[a-z]\.[a-z]$/i.test(p) || p.length > 200) continue;
    out.add(p);
    if (out.size >= 50) break;
  }
  return [...out];
}

/** Planning, architecture, review or backend-shaped prompts stay on Claude Code whatever files they name. */
const PLANNING = /\b(plan|planning|architect\w*|design doc|roadmap|strategy|spec(?:ification)?|migrat\w*|schema|database|security|threat|refactor (?:the )?(?:whole|entire|codebase)|trade-?offs?|why does|root cause|investigate|review (?:the|this|my)|ipc|main process|backend|api design)\b/i;
export function isPlanningPrompt(prompt: string): boolean {
  return PLANNING.test(prompt);
}

/**
 * Chooses the agent for one chat turn. Antigravity only when every file in play matches a frontend pattern:
 * files the prompt mentions win; without any, the files changed in the chat's recent turns are used.
 * Planning prompts, mixed turns and turns with no files stay on Claude Code.
 */
export function routeTurn(prompt: string, mentionedFiles: readonly string[], recentChangedFiles: readonly string[], patterns: readonly string[] = DEFAULT_FRONTEND_PATTERNS): RouteDecision {
  if (isPlanningPrompt(prompt)) return { kind: 'claude-code', reason: 'planning or architecture request', matched: [] };
  const fromPrompt = mentionedFiles.length > 0;
  const files = [...new Set((fromPrompt ? mentionedFiles : recentChangedFiles).map(norm).filter(Boolean))];
  if (files.length === 0) return { kind: 'claude-code', reason: 'no files to match', matched: [] };
  const front = files.filter((f) => matchesAny(f, patterns));
  const other = files.filter((f) => !matchesAny(f, patterns));
  if (front.length && other.length) return { kind: 'claude-code', reason: `mixed turn: ${other[0]} is not frontend`, matched: other.slice(0, 5) };
  if (!front.length) return { kind: 'claude-code', reason: `no frontend files (${files[0]})`, matched: files.slice(0, 5) };
  const more = front.length > 1 ? ` +${front.length - 1}` : '';
  return { kind: 'agent-cli', reason: `matched ${front[0]}${more}${fromPrompt ? '' : ' (recent changes)'}`, matched: front.slice(0, 5) };
}
