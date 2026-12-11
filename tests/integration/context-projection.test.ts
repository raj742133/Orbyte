// OUC-2: projection of approved memory into the user's AGENTS.md / CLAUDE.md through the real service and a temp workspace.
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createWorkspace } from '../../src/main/workspace';
import { createWorkspacePolicy, openWorkspaceRoot } from '../../src/main/fs-policy';
import { openDatabase } from '../../src/main/persistence/db';
import { createContextService } from '../../src/main/context/service';
import { createRedactor } from '../../src/main/redact';
import type { Workspace } from '../../src/main/workspace';
import { makeTempDir } from '../fixtures/temp-dirs';

async function setup() {
  const root = makeTempDir(join(tmpdir(), 'orbyte-proj-ws-'));
  const ws: Workspace = createWorkspace(createWorkspacePolicy(await openWorkspaceRoot(root)));
  const dbDir = makeTempDir(join(tmpdir(), 'orbyte-proj-db-'));
  const db = openDatabase({ file: join(dbDir, 'o.sqlite'), backupsDir: join(dbDir, 'b') }).db!;
  const svc = createContextService({ db, redactor: createRedactor() });
  const init = await svc.init(ws);
  for (const p of init.proposals) await svc.decide(ws, { proposalId: p.id, decision: 'approve' });
  const cur = await svc.read(ws, 'PROJECT.md');
  const p = await svc.propose(ws, { file: 'PROJECT.md', content: '# P\n\n## Constraints\n- ZEBRA-RULE\n', baseSha: cur.sha256, source: 'user' });
  await svc.decide(ws, { proposalId: p.id, decision: 'approve' });
  return { root, ws, svc };
}
const item = (plan: Awaited<ReturnType<Awaited<ReturnType<typeof setup>>['svc']['projectionPlan']>>, t: 'agents' | 'claude') => plan.items.find((i) => i.target === t)!;

describe('OUC-2 projection', () => {
  it('plans a diff without writing; apply writes the block and keeps user text; a second plan is a noop', async () => {
    const { root, ws, svc } = await setup();
    writeFileSync(join(root, 'AGENTS.md'), '# Mine\nkeep this\n');
    const plan = await svc.projectionPlan(ws);
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toBe('# Mine\nkeep this\n'); // plan never writes
    const a = item(plan, 'agents');
    expect(a.mode).toBe('append');
    expect(a.diff).toContain('ZEBRA-RULE');
    await svc.projectionApply(ws, { target: 'agents', beforeSha: a.beforeSha });
    const text = readFileSync(join(root, 'AGENTS.md'), 'utf8');
    expect(text.startsWith('# Mine\nkeep this\n')).toBe(true);
    expect(text).toContain('ZEBRA-RULE');
    expect(item(await svc.projectionPlan(ws), 'agents').mode).toBe('noop');
  });

  it('E5: a hand edit inside the block becomes a conflict and is never overwritten', async () => {
    const { root, ws, svc } = await setup();
    const a = item(await svc.projectionPlan(ws), 'agents');
    await svc.projectionApply(ws, { target: 'agents', beforeSha: a.beforeSha });
    const edited = readFileSync(join(root, 'AGENTS.md'), 'utf8').replace('ZEBRA-RULE', 'MY-OWN-EDIT');
    writeFileSync(join(root, 'AGENTS.md'), edited);
    const b = item(await svc.projectionPlan(ws), 'agents');
    expect(b.conflict).toBeTruthy();
    await expect(svc.projectionApply(ws, { target: 'agents', beforeSha: b.beforeSha })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toBe(edited);
  });

  it('apply refuses when the file changed after the user reviewed the diff', async () => {
    const { root, ws, svc } = await setup();
    writeFileSync(join(root, 'AGENTS.md'), 'v1\n');
    const a = item(await svc.projectionPlan(ws), 'agents');
    writeFileSync(join(root, 'AGENTS.md'), 'v2 changed meanwhile\n');
    await expect(svc.projectionApply(ws, { target: 'agents', beforeSha: a.beforeSha })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toBe('v2 changed meanwhile\n');
  });

  it('CLAUDE.md is never created; an existing one gets one @AGENTS.md line on approval', async () => {
    const { root, ws, svc } = await setup();
    expect(item(await svc.projectionPlan(ws), 'claude')).toBeUndefined();
    writeFileSync(join(root, 'CLAUDE.md'), '# claude\n');
    const c = item(await svc.projectionPlan(ws), 'claude');
    expect(c.mode).toBe('append');
    await svc.projectionApply(ws, { target: 'claude', beforeSha: c.beforeSha });
    expect(readFileSync(join(root, 'CLAUDE.md'), 'utf8')).toBe('# claude\n@AGENTS.md\n');
  });

  it('remove strips only the block and restores the user text', async () => {
    const { root, ws, svc } = await setup();
    writeFileSync(join(root, 'AGENTS.md'), '# Mine\n');
    const a = item(await svc.projectionPlan(ws), 'agents');
    await svc.projectionApply(ws, { target: 'agents', beforeSha: a.beforeSha });
    await svc.projectionRemove(ws);
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toBe('# Mine\n');
  });

  it('only Claude Code is listed as verified', async () => {
    const { ws, svc } = await setup();
    expect(Object.keys((await svc.projectionPlan(ws)).verified)).toEqual(['claude-code']);
  });
});
