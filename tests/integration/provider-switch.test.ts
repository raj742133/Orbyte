// Claude Code <-> Antigravity in one chat: manual switch (provider.switched + handoff), per-turn auto-route and
// no silent fallback. Runs the task runner against fake `claude` and `agy` (Node scripts); no real CLI is run.
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorkspace, type Workspace } from '../../src/main/workspace';
import { createWorkspacePolicy, openWorkspaceRoot } from '../../src/main/fs-policy';
import { openDatabase } from '../../src/main/persistence/db';
import { createRecorder } from '../../src/main/agent/recorder';
import { createApprovalBroker } from '../../src/main/agent/runtime';
import { createTaskRunner } from '../../src/main/agent/tasks';
import { createContextService } from '../../src/main/context/service';
import { createRedactor } from '../../src/main/redact';
import { modelClientFor } from '../../src/main/providers/clients';
import type { Provider } from '../../src/shared/schemas/providers';
import { makeTempDir } from '../fixtures/temp-dirs';

const FAKE_AGY = `
const fs = require('node:fs');
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ cli: 'agy', args: process.argv.slice(2) }) + '\\n');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
if (process.env.FAKE_AGY === 'fail') {
  out({ type: 'result', status: 'ERROR', error: 'quota exhausted' });
  process.exit(1);
}
out({ type: 'init', conversation_id: 'conv-1' });
out({ type: 'result', conversation_id: 'conv-1', status: 'SUCCESS', response: '{"type":"final","message":"agy done"}' });
`;
const FAKE_CLAUDE = `
const fs = require('node:fs');
const args = process.argv.slice(2);
let stdin = '';
process.stdin.on('data', (d) => (stdin += d));
process.stdin.on('end', () => {
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ cli: 'claude', args, stdin }) + '\\n');
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  out({ type: 'system', subtype: 'init', session_id: 'sess-1' });
  out({ type: 'result', subtype: 'success', is_error: false, session_id: 'sess-1', result: '{"type":"final","message":"claude done"}' });
});
`;

const saved = { FAKE_AGY: process.env['FAKE_AGY'], FAKE_LOG: process.env['FAKE_LOG'] };
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) (v === undefined ? delete process.env[k] : (process.env[k] = v));
});

const base = { secretRefId: null, billing: 'quota', privacy: 'unknown', latencyMs: 'unknown', enabled: true, capabilities: {} as Provider['capabilities'], quotaNotice: null, createdAt: 0 } as const;
const CLAUDE: Provider = { ...base, id: '00000000-0000-4000-8000-0000000000c1', label: 'Claude CLI', kind: 'claude-code', target: JSON.stringify({ command: 'claude', loginTermsAcknowledged: true }) };
const AGY: Provider = { ...base, id: '00000000-0000-4000-8000-0000000000a1', label: 'Antigravity CLI', kind: 'agent-cli', target: JSON.stringify({ command: 'agy', mode: 'login', loginTermsAcknowledged: true }) };

async function setup(opts: { ctx?: boolean; agy?: 'ok' | 'fail' } = {}) {
  const dir = makeTempDir(join(tmpdir(), 'orbyte-switch-'));
  writeFileSync(join(dir, 'agy.js'), FAKE_AGY);
  writeFileSync(join(dir, 'claude.js'), FAKE_CLAUDE);
  writeFileSync(join(dir, 'log.ndjson'), '');
  process.env['FAKE_AGY'] = opts.agy ?? 'ok';
  process.env['FAKE_LOG'] = join(dir, 'log.ndjson');
  const wsDir = makeTempDir(join(tmpdir(), 'orbyte-switch-ws-'));
  const ws: Workspace = createWorkspace(createWorkspacePolicy(await openWorkspaceRoot(wsDir)));
  const dbDir = makeTempDir(join(tmpdir(), 'orbyte-switch-db-'));
  const db = openDatabase({ file: join(dbDir, 'o.sqlite'), backupsDir: join(dbDir, 'b') }).db!;
  const recorder = createRecorder(db);
  const svc = createContextService({ db, redactor: createRedactor() });
  const handoffs: string[] = [];
  const runner = createTaskRunner({
    recorder,
    broker: createApprovalBroker(),
    provider: (id) => [CLAUDE, AGY].find((p) => p.id === id)!,
    workspace: () => ws,
    writeHandoff: async (_w, t) => void handoffs.push(t),
    ...(opts.ctx ? { context: (w: Workspace, o: { budget?: number; handoff?: { text: string; from: string } | null }) => svc.buildInjection(w, o) } : {}),
    clientFor: (prov, ctx) =>
      modelClientFor(prov, { reveal: async () => 'unused', ...ctx, resolve: () => ({ file: process.execPath, prefixArgs: [join(dir, prov.kind === 'claude-code' ? 'claude.js' : 'agy.js')] }), passEnv: [/^FAKE_/] }),
  });
  const calls = () =>
    readFileSync(join(dir, 'log.ndjson'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { cli: 'agy' | 'claude'; args: string[]; stdin?: string });
  const payloadOf = (taskId: string, type: string) => recorder.events(taskId).filter((e) => e.type === type).map((e) => JSON.parse(e.redactedPayloadJson) as Record<string, unknown>);
  return { recorder, runner, svc, ws, handoffs, calls, payloadOf };
}

describe('manual provider switch in one chat', () => {
  it('records provider.switched, writes a handoff and gives it to the new provider (memory off: in the seed)', async () => {
    const s = await setup();
    const t = await s.runner.start({ providerId: CLAUDE.id, prompt: 'build a toolbar' });
    await s.runner.settled(t.id);
    expect(s.payloadOf(t.id, 'provider.run')[0]).toMatchObject({ kind: 'claude-code', status: 'ok' });

    await s.runner.start({ providerId: AGY.id, prompt: 'now polish it', taskId: t.id, model: 'gemini-4-hydrogen', effort: 'high' });
    await s.runner.settled(t.id);
    const sw = s.payloadOf(t.id, 'provider.switched');
    expect(sw).toEqual([{ fromKind: 'claude-code', toKind: 'agent-cli', model: 'gemini-4-hydrogen', effort: 'high', reason: 'manual' }]);
    const note = s.handoffs.find((h) => h.includes('switched from Claude Code to Antigravity'));
    expect(note).toContain('User asked: build a toolbar');
    const agy = s.calls().find((c) => c.cli === 'agy')!;
    const prompt = agy.args[agy.args.indexOf('-p') + 1]!;
    expect(prompt).toContain('switched from Claude Code to Antigravity');
    expect(agy.args).toEqual(expect.arrayContaining(['--model', 'gemini-4-hydrogen', '--effort', 'high']));
    expect(s.payloadOf(t.id, 'provider.run').map((p) => p['kind'])).toEqual(['claude-code', 'agent-cli']);

    // Same provider again: no new switch event.
    await s.runner.start({ providerId: AGY.id, prompt: 'and again', taskId: t.id });
    await s.runner.settled(t.id);
    expect(s.payloadOf(t.id, 'provider.switched')).toHaveLength(1);
  }, 30_000);

  it('with project memory, the switch handoff goes through the injection path (context.supplied lists it)', async () => {
    const s = await setup({ ctx: true });
    const init = await s.svc.init(s.ws);
    for (const p of init.proposals) await s.svc.decide(s.ws, { proposalId: p.id, decision: 'approve' });
    const t = await s.runner.start({ providerId: AGY.id, prompt: 'first' });
    await s.runner.settled(t.id);
    await s.runner.start({ providerId: CLAUDE.id, prompt: 'second', taskId: t.id });
    await s.runner.settled(t.id);
    const supplied = s.payloadOf(t.id, 'context.supplied').pop()!;
    expect((supplied['parts'] as { name: string }[]).map((p) => p.name)).toContain('Handoff');
    const claude = s.calls().find((c) => c.cli === 'claude')!;
    expect(claude.stdin).toContain('switched from Antigravity to Claude Code');
  }, 30_000);
});

describe('auto-route per turn', () => {
  const autoRoute = { frontendProviderId: AGY.id, model: 'gemini-4-hydrogen', effort: 'xhigh' as const };
  it('sends a frontend-only turn to Antigravity and a backend turn to Claude Code, recording route.decided', async () => {
    const s = await setup();
    const t = await s.runner.start({ providerId: CLAUDE.id, prompt: 'restyle @src/renderer/App.tsx', autoRoute });
    await s.runner.settled(t.id);
    expect(s.calls().map((c) => c.cli)).toEqual(['agy']);
    expect(s.calls()[0]!.args).toEqual(expect.arrayContaining(['--model', 'gemini-4-hydrogen', '--effort', 'xhigh']));
    expect(s.payloadOf(t.id, 'route.decided')[0]).toMatchObject({ kind: 'agent-cli', reason: 'matched src/renderer/App.tsx' });

    await s.runner.start({ providerId: CLAUDE.id, prompt: 'fix src/main/index.ts', taskId: t.id, autoRoute });
    await s.runner.settled(t.id);
    expect(s.calls().map((c) => c.cli)).toEqual(['agy', 'claude']);
    expect(s.payloadOf(t.id, 'route.decided')[1]).toMatchObject({ kind: 'claude-code' });
    expect(s.payloadOf(t.id, 'provider.switched')[0]).toMatchObject({ fromKind: 'agent-cli', toKind: 'claude-code', reason: 'auto' });
  }, 30_000);

  it('a failed Antigravity turn fails the chat with no silent fallback to Claude Code', async () => {
    const s = await setup({ agy: 'fail' });
    const t = await s.runner.start({ providerId: CLAUDE.id, prompt: 'tweak styles/app.css', autoRoute });
    await s.runner.settled(t.id);
    expect(s.calls().map((c) => c.cli)).toEqual(['agy']);
    expect(s.recorder.getTask(t.id).status).toBe('failed');
    expect(s.payloadOf(t.id, 'provider.run')[0]).toMatchObject({ kind: 'agent-cli', status: 'failed' });
  }, 30_000);

  it('rejects an auto-route provider that is not Antigravity', async () => {
    const s = await setup();
    await expect(s.runner.start({ providerId: CLAUDE.id, prompt: 'edit a.css', autoRoute: { frontendProviderId: CLAUDE.id } })).rejects.toThrow(/not an Antigravity provider/);
  });
});
