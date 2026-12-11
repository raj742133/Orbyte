// Phase 6: Proof Mode results survive a restart. Real node:sqlite in a temp dir, real migrations.
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../../src/main/persistence/db';
import { createProof } from '../../src/main/proof';
import { createProofHistory, MAX_PER_PROJECT } from '../../src/main/proof-history';
import type { Workspace } from '../../src/main/workspace';
import type { ProofResult } from '../../src/shared/schemas/proof';
import { makeTempDir } from '../fixtures/temp-dirs';

const dirs: string[] = [];
const dbs: DatabaseSync[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) {
    try {
      d.close();
    } catch {
      /* already closed */
    }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = makeTempDir(join(tmpdir(), 'orbyte-proofhist-'));
  dirs.push(d);
  return d;
};
const open = (dir: string) => {
  const r = openDatabase({ file: join(dir, 'orbyte.sqlite'), backupsDir: join(dir, 'backups') });
  expect(r.safeMode).toBe(false);
  dbs.push(r.db!);
  return r.db!;
};
const result = (startedAt: number, verdict: ProofResult['verdict'] = 'passed', evidence = 'ok'): ProofResult => ({
  revision: 'abc123',
  dirty: false,
  startedAt,
  checks: [
    {
      id: 'lint',
      state: verdict === 'passed' ? 'passed' : 'failed',
      command: 'npm run lint',
      exitCode: verdict === 'passed' ? 0 : 1,
      durationMs: 5,
      revision: 'abc123',
      evidence,
    },
  ],
  counts: { passed: verdict === 'passed' ? 1 : 0, failed: verdict === 'passed' ? 0 : 1, skipped: 0, unverified: 0 },
  verdict,
});

describe('proof history', () => {
  it('keeps results across closing and reopening the database, newest first', () => {
    const dir = tmp();
    const db = open(dir);
    const h = createProofHistory(db);
    expect(h.record('p1', result(1))).toBe(true);
    expect(h.record('p1', result(2, 'failed', 'error TS2322'))).toBe(true);
    db.close();
    const again = createProofHistory(open(dir));
    const rows = again.list('p1');
    expect(rows.map((r) => r.startedAt)).toEqual([2, 1]);
    expect(rows[0]).toMatchObject({ verdict: 'failed' });
    expect(rows[0]!.checks[0]!.evidence).toBe('error TS2322');
  });

  it('keeps each project separate', () => {
    const h = createProofHistory(open(tmp()));
    h.record('a', result(1));
    h.record('b', result(2));
    expect(h.list('a').map((r) => r.startedAt)).toEqual([1]);
    expect(h.list('b').map((r) => r.startedAt)).toEqual([2]);
    expect(h.list('c')).toEqual([]);
  });

  it(`keeps only the newest ${MAX_PER_PROJECT} per project and never prunes another project`, () => {
    const h = createProofHistory(open(tmp()));
    h.record('other', result(999));
    for (let i = 1; i <= MAX_PER_PROJECT + 5; i++) h.record('p', result(i));
    const rows = h.list('p', MAX_PER_PROJECT);
    expect(rows).toHaveLength(MAX_PER_PROJECT);
    expect(rows[0]!.startedAt).toBe(MAX_PER_PROJECT + 5);
    expect(rows.at(-1)!.startedAt).toBe(6);
    expect(h.list('other')).toHaveLength(1);
  });

  it('clear removes only the given project runs, and is safe without a database', () => {
    const h = createProofHistory(open(tmp()));
    h.record('a', result(1));
    h.record('a', result(2));
    h.record('b', result(3));
    expect(h.clear('a')).toBe(2);
    expect(h.list('a')).toEqual([]);
    expect(h.list('b')).toHaveLength(1);
    expect(h.clear('a')).toBe(0);
    expect(createProofHistory(null).clear('a')).toBe(0);
  });

  it('skips a damaged or tampered row instead of returning it', () => {
    const db = open(tmp());
    const h = createProofHistory(db);
    h.record('p', result(1));
    const ins = db.prepare('INSERT INTO proof_runs (project_id, started_at, verdict, result_json) VALUES (?, ?, ?, ?)');
    ins.run('p', 2, 'passed', '{not json');
    ins.run('p', 3, 'passed', JSON.stringify({ verdict: 'passed', checks: 'rm -rf' }));
    expect(h.list('p').map((r) => r.startedAt)).toEqual([1]);
  });

  it('does not store or throw without a database, or when storing fails', () => {
    expect(createProofHistory(null).record('p', result(1))).toBe(false);
    expect(createProofHistory(null).list('p')).toEqual([]);
    const db = open(tmp());
    db.exec('DROP TABLE proof_runs');
    const h = createProofHistory(db);
    expect(h.record('p', result(1))).toBe(false);
    expect(h.list('p')).toEqual([]);
  });

  it('refuses to store a result that does not match the schema', () => {
    const h = createProofHistory(open(tmp()));
    expect(h.record('p', { ...result(1), verdict: 'great' } as unknown as ProofResult)).toBe(false);
    expect(h.list('p')).toEqual([]);
  });

  it('a real run is recorded, and a failing history never fails the run', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { lint: 'x' } }));
    const fake = join(dir, '_fake-npm.js');
    writeFileSync(fake, "console.log('lint ok SECRET-123'); process.exit(0);");
    const h = createProofHistory(open(tmp()));
    const mk = (history: Parameters<typeof createProof>[0]['history']) =>
      createProof({
        workspace: () => ({ root: dir }) as unknown as Workspace,
        redact: (s) => s.replaceAll('SECRET-123', '[redacted]'),
        npm: () => ({ file: process.execPath, args: [fake] }),
        history,
      });
    const r = await mk({ record: (x) => void h.record('p', x), list: (n) => h.list('p', n) }).run(['lint']);
    expect(r.verdict).toBe('passed');
    const stored = h.list('p');
    expect(stored).toHaveLength(1);
    expect(stored[0]).toEqual(r);
    expect(JSON.stringify(stored)).not.toContain('SECRET-123');
    const broken = mk({
      record: () => {
        throw new Error('disk full');
      },
      list: () => [],
    });
    await expect(broken.run(['lint'])).resolves.toMatchObject({ verdict: 'passed' });
  });
});
