// Phase 6 Proof Mode: evidence states must be accurate and a green summary must never hide skipped/unverified.
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanEnv, createProof, defaultNpm } from '../../src/main/proof';
import { ProofResult } from '../../src/shared/schemas/proof';
import type { Workspace } from '../../src/main/workspace';
import { makeTempDir } from '../fixtures/temp-dirs';

let dir: string;
beforeEach(() => {
  dir = makeTempDir(join(tmpdir(), 'orbyte-proof-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A fake npm: `node fake.js run <id>` behaves per id so no real project script is needed. */
function fakeNpm() {
  const f = join(dir, '_fake-npm.js');
  writeFileSync(
    f,
    [
      "const id = process.argv[3];",
      "if (id === 'lint') { console.log('lint ok SECRET-123'); process.exit(0); }",
      "if (id === 'typecheck') { console.error('error TS2322'); process.exit(2); }",
      "if (id === 'test') { setTimeout(() => {}, 60000); }",
      "else if (id === 'build') { process.exit(0); }",
    ].join('\n'),
  );
  return () => ({ file: process.execPath, args: [f] });
}

const proof = (scripts: Record<string, string> | null, over: Partial<Parameters<typeof createProof>[0]> = {}) => {
  if (scripts) writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts }));
  return createProof({ workspace: () => ({ root: dir }) as unknown as Workspace, redact: (s) => s.replaceAll('SECRET-123', '[redacted]'), npm: fakeNpm(), ...over });
};

describe('proof mode', () => {
  it('records passed and failed with exit codes, duration, command, redacted evidence', async () => {
    const r = await proof({ lint: 'x', typecheck: 'x' }).run(['lint', 'typecheck']);
    expect(ProofResult.safeParse(r).success).toBe(true);
    const [lint, tc] = r.checks;
    expect(lint).toMatchObject({ id: 'lint', state: 'passed', exitCode: 0, command: 'npm run lint' });
    expect(lint!.evidence).toContain('[redacted]');
    expect(lint!.evidence).not.toContain('SECRET-123');
    expect(tc).toMatchObject({ state: 'failed', exitCode: 2 });
    expect(tc!.evidence).toContain('TS2322');
    expect(r.verdict).toBe('failed');
    expect(r.counts).toEqual({ passed: 1, failed: 1, skipped: 0, unverified: 0 });
  });

  it('a missing script is skipped, not passed, and the verdict is incomplete', async () => {
    const r = await proof({ lint: 'x' }).run(['lint', 'build']);
    expect(r.checks[1]).toMatchObject({ id: 'build', state: 'skipped', exitCode: null, durationMs: 0 });
    expect(r.verdict).toBe('incomplete');
  });

  it('all passed gives verdict passed', async () => {
    const r = await proof({ lint: 'x', build: 'x' }).run(['lint', 'build']);
    expect(r.verdict).toBe('passed');
  });

  it('a timeout is unverified with no pass claimed', async () => {
    const r = await proof({ test: 'x' }, { timeoutMs: 400 }).run(['test']);
    expect(r.checks[0]).toMatchObject({ state: 'unverified' });
    expect(r.checks[0]!.evidence).toContain('Timed out');
    expect(r.verdict).toBe('incomplete');
  });

  it('npm not found, unreadable package.json and no package.json are not passes', async () => {
    expect((await proof({ lint: 'x' }, { npm: () => null }).run(['lint'])).checks[0]!.state).toBe('unverified');
    writeFileSync(join(dir, 'package.json'), '{ not json');
    expect((await proof(null).run(['lint'])).checks[0]!.state).toBe('unverified');
    rmSync(join(dir, 'package.json'));
    expect((await proof(null).run(['lint'])).checks[0]!.state).toBe('skipped');
  });

  it('refuses without a workspace and de-duplicates checks', async () => {
    await expect(createProof({ workspace: () => null, redact: (s) => s }).run(['lint'])).rejects.toMatchObject({ code: 'NO_WORKSPACE' });
    expect((await proof({ lint: 'x' }).run(['lint', 'lint'])).checks).toHaveLength(1);
  });

  it('does not pass secret-looking environment variables to scripts', () => {
    const env = cleanEnv({ PATH: 'p', GITHUB_TOKEN: 't', MY_API_KEY: 'k', DB_PASSWORD: 'x', ELECTRON_RUN_AS_NODE: '1', HOME: 'h' });
    expect(Object.keys(env).sort()).toEqual(['HOME', 'PATH']);
  });
});

describe('proof mode against the real npm', () => {
  it('runs real scripts: pass, fail, and a missing script is skipped', async () => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts: { lint: 'node -e "process.exit(0)"', test: 'node -e "console.error(\'boom\');process.exit(3)"' } }));
    const r = await createProof({ workspace: () => ({ root: dir }) as unknown as Workspace, redact: (s) => s, npm: defaultNpm, timeoutMs: 60_000 }).run(['lint', 'test', 'build']);
    expect(r.checks[0]).toMatchObject({ id: 'lint', state: 'passed', exitCode: 0 });
    expect(r.checks[1]).toMatchObject({ id: 'test', state: 'failed', exitCode: 3 });
    expect(r.checks[1]!.evidence).toContain('boom');
    expect(r.checks[2]).toMatchObject({ id: 'build', state: 'skipped' });
    expect(r.verdict).toBe('failed');
  }, 90_000);
});

describe('proof single-flight and run() timeout', () => {
  it('rejects an overlapping run with BUSY and allows a later one', async () => {
    const proof = createProof({ workspace: () => ({ root: dir }) as unknown as Workspace, redact: (s) => s, npm: fakeNpm(), timeoutMs: 1_500 });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'x' } }));
    const first = proof.run(['test']); // hangs until its timeout
    await expect(proof.run(['lint'])).rejects.toMatchObject({ code: 'BUSY' });
    await first;
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts: { lint: 'x' } }));
    await expect(proof.run(['lint'])).resolves.toBeDefined();
  }, 30_000);

  it('run() timeout kills the whole tree, not just the direct child', async () => {
    const { run, isAlive } = await import('../../src/main/process');
    const f = join(dir, 'parent.js');
    writeFileSync(f, "const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {stdio:'inherit'}); console.log('CHILD ' + c.pid); setInterval(()=>{},1000);");
    const r = await run(process.execPath, [f], { timeoutMs: 1_500 });
    expect(r.timedOut).toBe(true);
    const pid = Number(/CHILD (\d+)/.exec(r.stdout)?.[1]);
    expect(pid).toBeGreaterThan(0);
    await new Promise((res) => setTimeout(res, 500));
    expect(isAlive(pid)).toBe(false);
  }, 30_000);
});

describe('allow-list environment', () => {
  it('passes only what a process needs and drops ambient secrets and control variables', async () => {
    const { allowListEnv } = await import('../../src/main/process');
    const out = allowListEnv({ PATH: 'p', SystemRoot: 'C:\Windows', HTTPS_PROXY: 'h', NODE_ENV: 'development', AWS_SECRET_ACCESS_KEY: 'x', GITHUB_TOKEN: 'y', GEMINI_API_KEY: 'z', NODE_OPTIONS: '--inspect', ELECTRON_RUN_AS_NODE: '1', ORBYTE_X: '1', MY_VAR: 'v' });
    expect(Object.keys(out).sort()).toEqual(['HTTPS_PROXY', 'NODE_ENV', 'PATH', 'SystemRoot']);
    expect(Object.keys(allowListEnv({ ANTHROPIC_API_KEY: 'k', PATH: 'p' }, [/^ANTHROPIC_/])).sort()).toEqual(['ANTHROPIC_API_KEY', 'PATH']);
  });
});

describe('proof shutdown and spawnStream backstop', () => {
  it('shutdown kills a running check tree and marks the result unverified', async () => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'x' } }));
    const proof = createProof({ workspace: () => ({ root: dir }) as unknown as Workspace, redact: (s) => s, npm: fakeNpm(), timeoutMs: 60_000 });
    const p = proof.run(['test']); // fake 'test' hangs for 60s
    await new Promise((r) => setTimeout(r, 800));
    expect(proof.active).toBe(true);
    proof.shutdown();
    const r = await p;
    expect(r.checks[0]!.state).toBe('unverified');
    expect(proof.active).toBe(false);
  }, 30_000);

  it('spawnStream settles after abort even when a survivor holds the pipes open', async () => {
    const { spawnStream } = await import('../../src/main/process');
    const ac = new AbortController();
    const f = join(dir, 'x.js');
    writeFileSync(f, "console.log('up'); setInterval(()=>{},1000);");
    const lines: string[] = [];
    const p = spawnStream(process.execPath, [f], { timeoutMs: 60_000, signal: ac.signal, onLine: (l) => lines.push(l) });
    await new Promise((r) => setTimeout(r, 800));
    ac.abort();
    const r = await p;
    expect(r.cancelled).toBe(true);
    expect(lines).toContain('up');
  }, 30_000);
});
