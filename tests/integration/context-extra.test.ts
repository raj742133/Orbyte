// OUC-1 remaining tests: UT1 manifest, UT5 proposal states, UT7 redaction, I3 restart, R5 no DB, S6 paths, S11 import boundary, I8 overhead.
import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createWorkspace } from '../../src/main/workspace';
import { createWorkspacePolicy, openWorkspaceRoot } from '../../src/main/fs-policy';
import { openDatabase } from '../../src/main/persistence/db';
import { createRedactor } from '../../src/main/redact';
import { createContextService } from '../../src/main/context/service';
import { ContextManifest, ContextFileRequest, DIGEST_BUDGET } from '../../src/shared/schemas/context';

async function rig() {
  const dbDir = makeTempDir(join(tmpdir(), 'orbyte-ctx2-db-'));
  const file = join(dbDir, 'o.sqlite');
  const backupsDir = join(dbDir, 'b');
  const store = openDatabase({ file, backupsDir });
  const svc = createContextService({ db: store.db, redactor: createRedactor() });
  const dir = makeTempDir(join(tmpdir(), 'orbyte-ctx2-ws-'));
  const policy = createWorkspacePolicy(await openWorkspaceRoot(dir));
  const ws = createWorkspace(policy, { trash: async (abs) => rmSync(abs, { recursive: true, force: true }) });
  return { svc, ws, dir, file, backupsDir, store };
}

async function approveAll(r: Awaited<ReturnType<typeof rig>>) {
  const init = await r.svc.init(r.ws);
  for (const p of init.proposals) await r.svc.decide(r.ws, { proposalId: p.id, decision: 'approve' });
  const cur = await r.svc.read(r.ws, 'PROJECT.md');
  const p = await r.svc.propose(r.ws, { file: 'PROJECT.md', content: '# P\n\n## Constraints\n- KEEP-ME\n', baseSha: cur.sha256, source: 'user' });
  await r.svc.decide(r.ws, { proposalId: p.id, decision: 'approve' });
}

describe('UT1 manifest schema', () => {
  const ok = { schemaVersion: 1, projectId: '3f2b8c1e-5d4a-4b7e-9c11-0a1b2c3d4e5f', files: ['PROJECT.md'], budgets: { 'PROJECT.md': 6000, 'STATE.md': 4000, digest: 8000 } };
  it('accepts a valid manifest and rejects unknown keys, hashes, bad versions and bad files', () => {
    expect(ContextManifest.safeParse(ok).success).toBe(true);
    for (const bad of [
      { ...ok, hashes: { 'PROJECT.md': 'x' } },
      { ...ok, schemaVersion: 2 },
      { ...ok, files: ['../x.md'] },
      { ...ok, files: [] },
      { ...ok, projectId: 'not-a-uuid' },
      { ...ok, budgets: { ...ok.budgets, digest: 999999 } },
    ]) expect(ContextManifest.safeParse(bad).success).toBe(false);
  });
});

describe('S6 path inputs', () => {
  it('only the three fixed names are accepted as a file', () => {
    for (const f of ['../PROJECT.md', 'PROJECT.md/', 'a/PROJECT.md', 'C:\\PROJECT.md', 'project.md', 'PROJECT.md\0', '']) expect(ContextFileRequest.safeParse({ file: f }).success).toBe(false);
    expect(ContextFileRequest.safeParse({ file: 'STATE.md' }).success).toBe(true);
  });
});

describe('UT5 proposal state machine', () => {
  it('an approved proposal cannot be decided again, and a rejected one cannot be approved', async () => {
    const r = await rig();
    const init = await r.svc.init(r.ws);
    const [a, b] = init.proposals;
    const done = await r.svc.decide(r.ws, { proposalId: a!.id, decision: 'approve' });
    expect(['approved', 'applied']).toContain(done.state);
    await expect(r.svc.decide(r.ws, { proposalId: a!.id, decision: 'approve' })).rejects.toBeTruthy();
    const rej = await r.svc.decide(r.ws, { proposalId: b!.id, decision: 'reject' });
    expect(rej.state).toBe('rejected');
    await expect(r.svc.decide(r.ws, { proposalId: b!.id, decision: 'approve' })).rejects.toBeTruthy();
    await expect(r.svc.decide(r.ws, { proposalId: 'does-not-exist', decision: 'approve' })).rejects.toBeTruthy();
  });
});

describe('UT7 redaction', () => {
  it('secret-shaped text is removed from proposal content and diff, and the proposal is flagged', async () => {
    const r = await rig();
    await approveAll(r);
    const cur = await r.svc.read(r.ws, 'STATE.md');
    const secrets = ['ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8', 'AKIA' + 'ABCDEFGHIJKLMNOP', '-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----'];
    const p = await r.svc.propose(r.ws, { file: 'STATE.md', content: `notes\n${secrets.join('\n')}\n`, baseSha: cur.sha256, source: 'user' });
    for (const s of secrets) {
      expect(p.content).not.toContain(s.slice(0, 20));
      expect(p.diff).not.toContain(s.slice(0, 20));
    }
    expect(p.redacted).toBe(true);
  });
});

describe('I3 restart', () => {
  it('approved memory survives closing and reopening the database', async () => {
    const r = await rig();
    await approveAll(r);
    const before = await r.svc.buildInjection(r.ws, {});
    expect(before.text).toContain('KEEP-ME');
    r.store.db?.close();
    const again = openDatabase({ file: r.file, backupsDir: r.backupsDir });
    const svc2 = createContextService({ db: again.db, redactor: createRedactor() });
    const after = await svc2.buildInjection(r.ws, {});
    expect(after.text).toBe(before.text);
    expect(after.parts.map((p) => p.sha256)).toEqual(before.parts.map((p) => p.sha256));
    expect((await svc2.status(r.ws)).mode).toBe('on');
    again.db?.close();
  });
});

describe('R5 database unavailable', () => {
  it('injects nothing, reports no memory and refuses writes with SAFE_MODE', async () => {
    const r = await rig();
    const svc = createContextService({ db: null, redactor: createRedactor() });
    expect((await svc.buildInjection(r.ws, {})).text).toBe('');
    expect((await svc.status(r.ws)).mode).toBe('none');
    await expect((async () => svc.init(r.ws))()).rejects.toMatchObject({ code: 'SAFE_MODE' });
  });
});

describe('I8 injection overhead', () => {
  it('building the digest stays far below a run start (generous bound) and within budget', async () => {
    const r = await rig();
    await approveAll(r);
    await r.svc.buildInjection(r.ws, {});
    const t = performance.now();
    let last = await r.svc.buildInjection(r.ws, {});
    for (let i = 0; i < 19; i++) last = await r.svc.buildInjection(r.ws, {});
    const per = (performance.now() - t) / 20;
    console.log(`OUC-1 I8: buildInjection avg ${per.toFixed(1)} ms, ${last.text.length} chars`);
    expect(per).toBeLessThan(250);
    expect(last.text.length).toBeLessThanOrEqual(DIGEST_BUDGET);
  });
});

describe('S11 import boundary', () => {
  const walk = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
  it('context main code has no electron or process-spawning imports; the renderer never imports main code', () => {
    for (const f of walk('src/main/context').filter((x) => x.endsWith('.ts'))) {
      const t = readFileSync(f, 'utf8');
      expect(t, f).not.toMatch(/from ['"](electron|node:child_process|child_process|node:net|node:http|node:https)['"]/);
      expect(t, f).not.toMatch(/\bfetch\(/);
    }
    for (const f of walk('src/renderer/src').filter((x) => /\.tsx?$/.test(x))) expect(readFileSync(f, 'utf8'), f).not.toMatch(/from ['"][./]+\/main\//);
  });
});

import { existsSync, writeFileSync } from 'node:fs';
import { buildHandoff } from '../../src/main/context/injection';
import { makeTempDir } from '../fixtures/temp-dirs';

type Rig = Awaited<ReturnType<typeof rig>>;
async function seedIntent(r: Rig, content: string) {
  const cur = await r.svc.read(r.ws, 'STATE.md');
  const p = await r.svc.propose(r.ws, { file: 'STATE.md', content, baseSha: cur.sha256, source: 'user' });
  const db = r.store.db!;
  const row = db.prepare('SELECT project_id, new_sha FROM context_proposals WHERE id = ?').get(p.id) as { project_id: string; new_sha: string };
  db.prepare("UPDATE context_proposals SET state = 'approved' WHERE id = ?").run(p.id);
  db.prepare('INSERT INTO context_write_intents (proposal_id, project_id, file, new_sha, created_at) VALUES (?, ?, ?, ?, ?)').run(p.id, row.project_id, 'STATE.md', row.new_sha, Date.now());
  return { p, db };
}
const stateOf = (db: NonNullable<Rig['store']['db']>, id: string) => (db.prepare('SELECT state FROM context_proposals WHERE id = ?').get(id) as { state: string }).state;

describe('R1 crash before the file was written', () => {
  it('the intent is discarded, the proposal fails and the old approved text is still used', async () => {
    const r = await rig();
    await approveAll(r);
    const { p, db } = await seedIntent(r, '# S\nNEW-STATE-R1\n');
    await r.svc.status(r.ws);
    expect(stateOf(db, p.id)).toBe('failed');
    expect(db.prepare('SELECT COUNT(*) AS n FROM context_write_intents').get()).toMatchObject({ n: 0 });
    expect((await r.svc.buildInjection(r.ws, {})).text).not.toContain('NEW-STATE-R1');
  });
});

describe('R2 crash after the file was written, before approval was recorded', () => {
  it('the exact written file is adopted and used', async () => {
    const r = await rig();
    await approveAll(r);
    const { p, db } = await seedIntent(r, '# S\nNEW-STATE-R2\n');
    const content = (db.prepare('SELECT content FROM context_proposals WHERE id = ?').get(p.id) as { content: string }).content;
    const target = join(r.dir, '.orbyte', 'context', 'STATE.md');
    expect(existsSync(target)).toBe(true);
    writeFileSync(target, content);
    await r.svc.status(r.ws);
    expect(stateOf(db, p.id)).toBe('applied');
    expect((await r.svc.read(r.ws, 'STATE.md')).state).toBe('approved');
    expect((await r.svc.buildInjection(r.ws, {})).text).toContain('NEW-STATE-R2');
  });
  it('a file that differs from the intent is not adopted', async () => {
    const r = await rig();
    await approveAll(r);
    const { p, db } = await seedIntent(r, '# S\nNEW-STATE-R2b\n');
    writeFileSync(join(r.dir, '.orbyte', 'context', 'STATE.md'), '# S\nSOMETHING-ELSE\n');
    await r.svc.status(r.ws);
    expect(stateOf(db, p.id)).toBe('failed');
    expect((await r.svc.buildInjection(r.ws, {})).text).not.toContain('SOMETHING-ELSE');
  });
});

describe('R3 interrupted task handoff', () => {
  it('says the previous chat was interrupted', () => {
    const h = buildHandoff({ taskId: 't1', title: 'Fix it', status: 'failed', events: [{ type: 'task.interrupted', summary: 'Interrupted', redactedPayloadJson: '{}' }] });
    expect(h).toContain('was interrupted');
  });
});

describe('C3 approval while a run builds its injection', () => {
  it('the injection is wholly the old or wholly the new version', async () => {
    const r = await rig();
    await approveAll(r);
    const cur = await r.svc.read(r.ws, 'PROJECT.md');
    const p = await r.svc.propose(r.ws, { file: 'PROJECT.md', content: '# P\n\n## Constraints\n- NEW-MARK\n', baseSha: cur.sha256, source: 'user' });
    const [inj] = await Promise.all([r.svc.buildInjection(r.ws, {}), r.svc.decide(r.ws, { proposalId: p.id, decision: 'approve' })]);
    const old = inj.text.includes('KEEP-ME');
    const neu = inj.text.includes('NEW-MARK');
    expect(old !== neu).toBe(true);
    const after = await r.svc.buildInjection(r.ws, {});
    expect(after.text).toContain('NEW-MARK');
    expect(after.text).not.toContain('KEEP-ME');
  });
});

describe('UT2 file classification', () => {
  it('approved, previously approved, edited outside and missing', async () => {
    const r = await rig();
    await approveAll(r);
    const target = join(r.dir, '.orbyte', 'context', 'PROJECT.md');
    const approvedText = readFileSync(target, 'utf8');
    expect((await r.svc.read(r.ws, 'PROJECT.md')).state).toBe('approved');
    writeFileSync(target, approvedText + '\nOUTSIDE\n');
    expect((await r.svc.read(r.ws, 'PROJECT.md')).state).toBe('changed-outside');
    expect((await r.svc.buildInjection(r.ws, {})).text).not.toContain('OUTSIDE');
    writeFileSync(target, approvedText);
    expect((await r.svc.read(r.ws, 'PROJECT.md')).state).toBe('approved');
    rmSync(target);
    expect((await r.svc.read(r.ws, 'PROJECT.md')).state).toBe('missing');
  });
});
