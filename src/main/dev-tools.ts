// Tool extensions run from the main process: REST client (Thunder Client), Docker, SQLite (SQLTools) and Playwright
// tests. Each runs only on a direct user action in its panel. Requests and SQL are user input; docker and test
// output are untrusted text. Nothing here uses a shell: executables get argv arrays.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { allowListEnv, run, spawnStream, which } from './process';

// ------------------------------------------------------------------------------------------------ REST client
export interface HttpRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';
  url: string;
  headers: { name: string; value: string }[];
  body?: string | undefined;
}
export interface HttpResponse {
  status: number;
  statusText: string;
  ms: number;
  headers: { name: string; value: string }[];
  body: string;
  size: number;
  truncated: boolean;
}
const MAX_BODY = 5 * 1024 * 1024;

export async function sendHttp(req: HttpRequest, fetchImpl: typeof fetch = fetch): Promise<HttpResponse> {
  const url = new URL(req.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Only http and https URLs are supported.');
  const headers = new Headers();
  for (const h of req.headers) if (h.name.trim()) headers.append(h.name.trim(), h.value);
  const started = Date.now();
  const res = await fetchImpl(url, {
    method: req.method,
    headers,
    ...(req.body !== undefined && req.method !== 'GET' && req.method !== 'HEAD' ? { body: req.body } : {}),
    redirect: 'follow',
    signal: AbortSignal.timeout(30_000),
  });
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  if (res.body) {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_BODY) {
        truncated = true;
        await reader.cancel();
        break;
      }
      chunks.push(value);
    }
  }
  const body = new TextDecoder().decode(Buffer.concat(chunks));
  return { status: res.status, statusText: res.statusText, ms: Date.now() - started, headers: [...res.headers].map(([name, value]) => ({ name, value })).slice(0, 200), body, size, truncated };
}

// ------------------------------------------------------------------------------------------------ Docker
export interface DockerItem {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
}
export type DockerAction = 'start' | 'stop' | 'restart' | 'logs' | 'rm' | 'rmi';
const DOCKER_ID = /^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,200}$/;

/** `docker ... --format '{{json .}}'` output, one JSON object per line. Pure. */
export function parseDockerLines(out: string, kind: 'containers' | 'images'): DockerItem[] {
  return out
    .split(/\r?\n/)
    .flatMap((l) => {
      try {
        const o = JSON.parse(l) as Record<string, string>;
        return kind === 'containers'
          ? [{ id: o['ID'] ?? '', name: o['Names'] ?? '', image: o['Image'] ?? '', state: o['State'] ?? '', status: o['Status'] ?? '' }]
          : [{ id: o['ID'] ?? '', name: `${o['Repository'] ?? ''}:${o['Tag'] ?? ''}`, image: o['Repository'] ?? '', state: '', status: o['Size'] ?? '' }];
      } catch {
        return [];
      }
    })
    .filter((x) => DOCKER_ID.test(x.id))
    .slice(0, 500);
}

export function createDocker(docker: string | null = which('docker')) {
  const env = allowListEnv(process.env);
  const exec = (args: string[], timeoutMs = 20_000) => run(docker!, args, { env, timeoutMs, maxBuffer: 4 * 1024 * 1024 });
  return {
    async list(): Promise<{ available: boolean; error?: string; containers: DockerItem[]; images: DockerItem[] }> {
      if (!docker) return { available: false, containers: [], images: [] };
      const [c, i] = await Promise.all([exec(['ps', '-a', '--no-trunc', '--format', '{{json .}}']), exec(['images', '--format', '{{json .}}'])]);
      if (c.code !== 0) return { available: true, error: (c.stderr.split('\n').find((l) => l.trim()) ?? 'Docker is not running.').slice(0, 300), containers: [], images: [] };
      return { available: true, containers: parseDockerLines(c.stdout, 'containers'), images: parseDockerLines(i.stdout, 'images') };
    },
    async act(action: DockerAction, id: string): Promise<{ ok: boolean; output: string }> {
      if (!docker) return { ok: false, output: 'Docker was not found on PATH.' };
      if (!DOCKER_ID.test(id)) return { ok: false, output: 'Invalid container or image id.' };
      const args = action === 'logs' ? ['logs', '--tail', '500', '--', id] : action === 'rm' ? ['rm', '--', id] : action === 'rmi' ? ['rmi', '--', id] : [action, '--', id];
      const r = await exec(args, 60_000);
      return { ok: r.code === 0, output: `${r.stdout}${r.stderr}`.slice(-200_000) };
    },
  };
}

// ------------------------------------------------------------------------------------------------ SQLite
export interface SqlResult {
  columns: string[];
  rows: (string | number | null)[][];
  truncated: boolean;
  tables: string[];
}
const cell = (v: unknown): string | number | null =>
  v === null || v === undefined ? null : typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : v instanceof Uint8Array ? `<${v.length} bytes>` : String(v);

/** Runs SQL on a database file opened read-only: a statement that writes fails. */
export function querySqlite(file: string, sql: string | null): SqlResult {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((t) => t.name);
    if (!sql || !sql.trim()) return { columns: [], rows: [], truncated: false, tables };
    const stmt = db.prepare(sql);
    const rows: (string | number | null)[][] = [];
    let columns: string[] = stmt.columns().map((c) => c.name);
    let truncated = false;
    for (const r of stmt.iterate() as Iterable<Record<string, unknown>>) {
      if (!columns.length) columns = Object.keys(r);
      if (rows.length >= 1000) {
        truncated = true;
        break;
      }
      rows.push(columns.map((c) => cell(r[c])));
    }
    return { columns, rows, truncated, tables };
  } finally {
    db.close();
  }
}

// ------------------------------------------------------------------------------------------------ Playwright tests
export interface PwTest {
  file: string;
  line: number;
  title: string;
  status?: 'passed' | 'failed' | 'skipped' | 'timedOut' | 'interrupted';
  error?: string;
  ms?: number;
}

/** Playwright's JSON reporter output (from --list or a run) as a flat list of tests. Pure. */
export function parsePlaywrightJson(out: string): PwTest[] {
  const start = out.indexOf('{');
  let data: unknown;
  try {
    data = JSON.parse(out.slice(start));
  } catch {
    return [];
  }
  const tests: PwTest[] = [];
  const walk = (suite: Record<string, unknown>, prefix: string[]) => {
    for (const spec of (suite['specs'] as Record<string, unknown>[] | undefined) ?? []) {
      const runs = ((spec['tests'] as Record<string, unknown>[] | undefined) ?? []).flatMap((t) => (t['results'] as Record<string, unknown>[] | undefined) ?? []);
      const last = runs[runs.length - 1];
      const err = last?.['error'] as { message?: string } | undefined;
      tests.push({
        file: String(spec['file'] ?? ''),
        line: Number(spec['line'] ?? 0),
        title: [...prefix, String(spec['title'] ?? '')].filter(Boolean).join(' › '),
        ...(last ? { status: last['status'] as PwTest['status'], ms: Number(last['duration'] ?? 0) } : {}),
        ...(err?.message ? { error: err.message.replace(/\u001b\[[0-9;]*m/g, '').slice(0, 4000) } : {}),
      });
      if (tests.length >= 2000) return;
    }
    for (const s of (suite['suites'] as Record<string, unknown>[] | undefined) ?? []) {
      const title = String(s['title'] ?? '');
      walk(s, /\.(spec|test)\.[cm]?[jt]sx?$/.test(title) ? prefix : [...prefix, title]);
    }
  };
  for (const s of ((data as { suites?: Record<string, unknown>[] })?.suites ?? [])) walk(s, []);
  return tests;
}

export async function runPlaywright(deps: { root: string; node: string | null; electronAsNode: boolean }, target: { list: boolean; file?: string | undefined; line?: number | undefined }): Promise<{ available: boolean; tests: PwTest[]; error?: string }> {
  const cli = join(deps.root, 'node_modules', '@playwright', 'test', 'cli.js');
  if (!existsSync(cli) || !deps.node) return { available: false, tests: [] };
  if (target.file && (/(^|[\\/])\.\.([\\/]|$)/.test(target.file) || /^([A-Za-z]:|[\\/])/.test(target.file))) return { available: true, tests: [], error: 'Invalid test file.' };
  const args = [cli, 'test', '--reporter=json', ...(target.list ? ['--list'] : []), ...(target.file ? [`${target.file}${target.line ? `:${target.line}` : ''}`] : [])];
  let out = '';
  const res = await spawnStream(deps.node, args, {
    cwd: deps.root,
    env: { ...allowListEnv(process.env), ...(deps.electronAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}), FORCE_COLOR: '0' },
    timeoutMs: target.list ? 60_000 : 15 * 60_000,
    maxBytes: 20 * 1024 * 1024,
    onLine: (l) => (out += `${l}\n`),
  });
  const tests = parsePlaywrightJson(out);
  if (!tests.length && res.code !== 0) return { available: true, tests, error: (res.timedOut ? 'The test run timed out.' : res.stderrTail.split('\n').find((l) => l.trim()) ?? 'Playwright failed.').slice(0, 400) };
  return { available: true, tests };
}
