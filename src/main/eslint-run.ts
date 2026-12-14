// ESLint extension: runs the open project's own ESLint (node_modules/eslint) on one file's current text and returns its
// problems. This executes code from the project (ESLint, its config and plugins), so the channel is a write and the
// extension is off until the user turns it on. Only the project's local ESLint is used; nothing is installed.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { allowListEnv, spawnStream } from './process';

export interface LintProblem {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  severity: 1 | 2;
  message: string;
  ruleId: string | null;
}

/** ESLint's --format json output for one file, as problems. Bad output gives []. Pure. */
export function parseEslintJson(out: string): LintProblem[] {
  let data: unknown;
  try {
    data = JSON.parse(out);
  } catch {
    return [];
  }
  const msgs = Array.isArray(data) ? ((data[0] as { messages?: unknown[] } | undefined)?.messages ?? []) : [];
  const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : d);
  return msgs.slice(0, 500).flatMap((m) => {
    if (!m || typeof m !== 'object') return [];
    const o = m as Record<string, unknown>;
    const line = num(o['line'], 1);
    const column = num(o['column'], 1);
    return [{ line, column, endLine: num(o['endLine'], line), endColumn: num(o['endColumn'], column + 1), severity: o['severity'] === 2 ? 2 : 1, message: String(o['message'] ?? '').slice(0, 500), ruleId: typeof o['ruleId'] === 'string' ? o['ruleId'].slice(0, 100) : null } as LintProblem];
  });
}

export async function runEslint(deps: { root: string; node: string | null; electronAsNode: boolean }, rel: string, text: string): Promise<{ available: boolean; problems: LintProblem[]; error?: string }> {
  const bin = join(deps.root, 'node_modules', 'eslint', 'bin', 'eslint.js');
  if (!existsSync(bin) || !deps.node) return { available: false, problems: [] };
  let out = '';
  const res = await spawnStream(deps.node, [bin, '--format', 'json', '--stdin', '--stdin-filename', rel], {
    cwd: deps.root,
    env: { ...allowListEnv(process.env), ...(deps.electronAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
    timeoutMs: 30_000,
    input: text,
    maxBytes: 4 * 1024 * 1024,
    onLine: (l) => (out += `${l}\n`),
  });
  // Exit 1 = lint problems found (normal); 2 = ESLint itself failed (config error).
  if (res.code === 2 || res.timedOut) return { available: true, problems: [], error: (res.timedOut ? 'ESLint timed out.' : res.stderrTail.split('\n').find((l) => l.trim()) ?? 'ESLint failed.').slice(0, 300) };
  return { available: true, problems: parseEslintJson(out) };
}
