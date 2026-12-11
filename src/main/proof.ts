// Proof Mode (Phase 6): runs the project's own lint/typecheck/test/build scripts and records honest evidence.
// passed = ran and exit 0; failed = ran and non-zero; skipped = no such script; unverified = no reliable result.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { AppError } from './errors';
import { allowListEnv, run, which } from './process';
import type { Workspace } from './workspace';
import type { Handlers } from './ipc/router';
import type { ProofCheckId, ProofResult } from '../shared/schemas/proof';

type CheckResult = ProofResult['checks'][number];
const SECRETISH = /token|secret|password|passwd|credential|api[_-]?key|private[_-]?key/i;
const EVIDENCE_CHARS = 3500;

export interface ProofDeps {
  workspace: () => Workspace | null;
  redact: (s: string) => string;
  /** Phase 6: where finished runs are kept and read back (per project). Omitted in tests that do not need history. */
  history?: { record(result: ProofResult): void; list(limit?: number): ProofResult[] };
  timeoutMs?: number;
  /** Tests override how `npm run <script>` is launched. */
  npm?: () => { file: string; args: string[] } | null;
}

/** npm.cmd cannot be spawned without a shell on Windows, so run npm's own entry script with node instead. */
export function defaultNpm(): { file: string; args: string[] } | null {
  if (process.platform !== 'win32') {
    const npm = which('npm');
    return npm ? { file: npm, args: [] } : null;
  }
  const node = which('node');
  if (!node) return null;
  const cli = join(dirname(node), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  return existsSync(cli) ? { file: node, args: [cli] } : null;
}

export function cleanEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(allowListEnv(env))) if (!SECRETISH.test(k)) out[k] = v;
  return out;
}

async function revisionOf(cwd: string): Promise<{ revision: string | null; dirty: boolean | null }> {
  const git = which('git');
  if (!git) return { revision: null, dirty: null };
  try {
    const head = await run(git, ['rev-parse', 'HEAD'], { cwd, timeoutMs: 10_000 });
    if (head.code !== 0) return { revision: null, dirty: null };
    const st = await run(git, ['status', '--porcelain'], { cwd, timeoutMs: 10_000 });
    return { revision: head.stdout.trim().slice(0, 40), dirty: st.code === 0 ? st.stdout.trim().length > 0 : null };
  } catch {
    return { revision: null, dirty: null };
  }
}

export function createProof(deps: ProofDeps) {
  let running = false;
  let ac = new AbortController();
  const runChecks = async (checks: readonly ProofCheckId[]): Promise<ProofResult> => {
      const ws = deps.workspace();
      if (!ws) throw new AppError('NO_WORKSPACE', 'Open a folder before running checks');
      const startedAt = Date.now();
      const { revision, dirty } = await revisionOf(ws.root);
      let scripts: Record<string, unknown> = {};
      let pkgProblem: string | null = null;
      try {
        const pkg = JSON.parse(await readFile(join(ws.root, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> };
        scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
      } catch (e) {
        pkgProblem = (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'package.json could not be read';
      }
      const npm = (deps.npm ?? defaultNpm)();
      const results: CheckResult[] = [];
      for (const id of [...new Set(checks)]) {
        const base = { id, revision, command: `npm run ${id}` };
        if (pkgProblem) {
          results.push({ ...base, state: 'unverified', exitCode: null, durationMs: 0, evidence: pkgProblem });
        } else if (ac.signal.aborted) {
          results.push({ ...base, state: 'unverified', exitCode: null, durationMs: 0, evidence: 'Cancelled before it ran (Orbyte was closing).' });
        } else if (typeof scripts[id] !== 'string') {
          results.push({ ...base, state: 'skipped', exitCode: null, durationMs: 0, evidence: `No "${id}" script in package.json; nothing was run.` });
        } else if (!npm) {
          results.push({ ...base, state: 'unverified', exitCode: null, durationMs: 0, evidence: 'npm could not be located; the check was not run.' });
        } else {
          const t0 = Date.now();
          try {
            const r = await run(npm.file, [...npm.args, 'run', id], { cwd: ws.root, env: cleanEnv(process.env), timeoutMs: deps.timeoutMs ?? 5 * 60_000, signal: ac.signal });
            const out = deps.redact(`${r.stdout}\n${r.stderr}`.trim()).slice(-EVIDENCE_CHARS);
            let state: CheckResult['state'] = 'failed';
            let note = '';
            if (ac.signal.aborted) {
              state = 'unverified';
              note = 'Cancelled while running (Orbyte was closing); no reliable result.\n';
            } else if (r.timedOut) {
              state = 'unverified';
              note = 'Timed out; no reliable result.\n';
            } else if (r.truncated) {
              state = 'unverified';
              note = 'Output limit reached; no reliable result.\n';
            } else if (r.code === 0) {
              state = 'passed';
            } else if (r.code === null) {
              state = 'unverified';
              note = 'Ended without an exit code.\n';
            }
            results.push({ ...base, state, exitCode: r.code, durationMs: Date.now() - t0, evidence: (note + out).slice(0, 4000) });
          } catch (e) {
            results.push({ ...base, state: 'unverified', exitCode: null, durationMs: Date.now() - t0, evidence: deps.redact(`Could not start: ${e instanceof Error ? e.message : String(e)}`).slice(0, 4000) });
          }
        }
      }
      const counts = { passed: 0, failed: 0, skipped: 0, unverified: 0 };
      for (const r of results) counts[r.state]++;
      const verdict = counts.failed > 0 ? 'failed' : counts.passed === results.length ? 'passed' : 'incomplete';
      return { revision, dirty, startedAt, checks: results, counts, verdict };
  };
  return {
    get active() {
      return running;
    },
    /** Kill any running check tree (app quit). */
    shutdown(): void {
      ac.abort();
    },
    /** Finished runs from this and earlier sessions, newest first. */
    history(limit?: number): ProofResult[] {
      return deps.history?.list(limit) ?? [];
    },
    /** One run at a time: overlapping runs would fight over the same project's build output. */
    async run(checks: readonly ProofCheckId[]): Promise<ProofResult> {
      if (running) throw new AppError('BUSY', 'Checks are already running.');
      running = true;
      ac = new AbortController();
      try {
        const result = await runChecks(checks);
        try {
          deps.history?.record(result);
        } catch {
          /* history is best effort: the run itself succeeded */
        }
        return result;
      } finally {
        running = false;
      }
    },
  };
}

export function proofHandlers(proof: ReturnType<typeof createProof>): Pick<Handlers, 'proof:run' | 'proof:history'> {
  return { 'proof:run': ({ checks }) => proof.run(checks), 'proof:history': (req) => proof.history(req?.limit) };
}
