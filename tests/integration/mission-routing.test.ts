// Missions routing (D): routeNode() decisions, and the mission service running real task runners against FAKE `agy` and
// `claude` CLIs (Node scripts; the real CLIs never run). Frontend steps go to Antigravity with the plan's model/effort,
// planning to Claude Code; an Antigravity failure pauses the step until the user retries on Claude Code or gives up.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { routeNode, routePlan } from '../../src/main/mission/route';
import { createMissionService } from '../../src/main/mission/service';
import { createTaskRunner } from '../../src/main/agent/tasks';
import { createApprovalBroker } from '../../src/main/agent/runtime';
import { createRecorder } from '../../src/main/agent/recorder';
import { openDatabase } from '../../src/main/persistence/db';
import { modelClientFor } from '../../src/main/providers/clients';
import { createWorkspace } from '../../src/main/workspace';
import { createWorkspacePolicy, openWorkspaceRoot } from '../../src/main/fs-policy';
import { MissionPlan, type MissionRouting } from '../../src/shared/schemas/mission';
import type { Provider } from '../../src/shared/schemas/providers';
import { makeTempDir } from '../fixtures/temp-dirs';

const AGY = '00000000-0000-4000-8000-0000000000a1';
const CLAUDE = '00000000-0000-4000-8000-0000000000c1';
const ROUTING: MissionRouting = { mode: 'by-area', frontend: { providerId: AGY, model: 'gemini-4-hydrogen', effort: 'high' }, default: { effort: 'medium' } };
const node = (o: { title?: string; prompt: string; ownedPaths?: string[]; agent?: never }) => ({ title: o.title ?? 'step', prompt: o.prompt, ownedPaths: o.ownedPaths ?? [], ...(o.agent ? { agent: o.agent } : {}) });

describe('routeNode', () => {
  it('sends an all-frontend step to Antigravity with the chosen model and effort, and says why', () => {
    const r = routeNode(node({ prompt: 'Restyle the header', ownedPaths: ['src/renderer/Header.tsx', 'src/renderer/app.css'] }), ROUTING);
    expect(r).toMatchObject({ kind: 'agent-cli', model: 'gemini-4-hydrogen', effort: 'high', source: 'by-area' });
    expect(r.reason).toMatch(/^matched src\/renderer\/Header\.tsx \+1/);
  });
  it('treats an owned folder as files inside it', () => {
    expect(routeNode(node({ prompt: 'Polish the UI', ownedPaths: ['src/renderer'] }), ROUTING)).toMatchObject({ kind: 'agent-cli', reason: 'matched src/renderer/' });
  });
  it('keeps planning, backend, mixed and file-less steps on Claude Code with the default effort', () => {
    expect(routeNode(node({ title: 'Plan', prompt: 'Plan the architecture for sync', ownedPaths: ['src/renderer/x.tsx'] }), ROUTING)).toMatchObject({ kind: 'claude-code', effort: 'medium', reason: 'planning or architecture step' });
    expect(routeNode(node({ prompt: 'Fix the handler', ownedPaths: ['src/main/ipc.ts'] }), ROUTING)).toMatchObject({ kind: 'claude-code' });
    expect(routeNode(node({ prompt: 'Wire it', ownedPaths: ['src/renderer/a.tsx', 'src/main/b.ts'] }), ROUTING).reason).toMatch(/^mixed turn/);
    expect(routeNode(node({ prompt: 'Tidy up' }), ROUTING)).toMatchObject({ kind: 'claude-code', reason: 'no files to match' });
  });
  it('a locked agent wins; routing off uses the mission provider', () => {
    const locked = { ...node({ prompt: 'x', ownedPaths: ['src/renderer/a.tsx'] }), agent: { kind: 'claude-code' as const, effort: 'low' as const, locked: true } };
    expect(routeNode(locked, ROUTING)).toMatchObject({ kind: 'claude-code', effort: 'low', source: 'locked' });
    expect(routeNode(node({ prompt: 'x', ownedPaths: ['a.css'] }), undefined)).toMatchObject({ kind: 'claude-code', source: 'off' });
    expect(routeNode(node({ prompt: 'x', ownedPaths: ['a.css'] }), { mode: 'off' }, 'agent-cli')).toMatchObject({ kind: 'agent-cli', source: 'off' });
    expect(Object.keys(routePlan([{ id: 'a', ...node({ prompt: 'x' }) }], ROUTING))).toEqual(['a']);
  });
  it('the plan schema validates routing and node agents', () => {
    const base = { title: 't', nodes: [{ id: 'a', title: 'a', prompt: 'p' }] };
    expect(MissionPlan.safeParse({ ...base, routing: ROUTING }).success).toBe(true);
    expect(MissionPlan.safeParse({ ...base, routing: { mode: 'by-area' } }).success).toBe(false);
    expect(MissionPlan.safeParse({ ...base, routing: { mode: 'by-area', frontend: { providerId: AGY, model: '--danger' } } }).success).toBe(false);
    expect(MissionPlan.safeParse({ ...base, nodes: [{ ...base.nodes[0], agent: { kind: 'shell' } }] }).success).toBe(false);
  });
});

// ---- the service with real task runners and fake CLIs ----
const FAKE_AGY = `
const fs = require('node:fs');
fs.appendFileSync(process.env.FAKE_LOG, 'agy ' + JSON.stringify(process.argv.slice(2)) + '\\n');
process.stderr.write('fake agy: quota exhausted\\n');
process.exit(1);
`;
const FAKE_CLAUDE = `
const fs = require('node:fs');
fs.appendFileSync(process.env.FAKE_LOG, 'claude ' + JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdin.resume();
process.stdin.on('end', () => {
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  out({ type: 'system', subtype: 'init', session_id: 'sess-1' });
  out({ type: 'result', subtype: 'success', is_error: false, session_id: 'sess-1', result: JSON.stringify({ type: 'final', message: 'done' }) });
});
`;

const prov = (id: string, kind: 'agent-cli' | 'claude-code'): Provider => ({
  id,
  label: kind,
  kind,
  target: JSON.stringify(kind === 'agent-cli' ? { command: 'agy', mode: 'login', loginTermsAcknowledged: true } : { command: 'claude', loginTermsAcknowledged: true }),
  secretRefId: null,
  billing: 'quota',
  privacy: 'unknown',
  latencyMs: 'unknown',
  enabled: true,
  capabilities: {} as Provider['capabilities'],
  quotaNotice: null,
  createdAt: 0,
});

const savedLog = process.env['FAKE_LOG'];
afterEach(() => {
  if (savedLog === undefined) delete process.env['FAKE_LOG'];
  else process.env['FAKE_LOG'] = savedLog;
});

async function setup() {
  const dir = makeTempDir(join(tmpdir(), 'orbyte-mroute-'));
  const agy = join(dir, 'fake-agy.js');
  const claude = join(dir, 'fake-claude.js');
  writeFileSync(agy, FAKE_AGY);
  writeFileSync(claude, FAKE_CLAUDE);
  const log = join(dir, 'log.txt');
  writeFileSync(log, '');
  process.env['FAKE_LOG'] = log;
  const root = makeTempDir(join(tmpdir(), 'orbyte-mroute-repo-'));
  const g = (...a: string[]) => execFileSync('git', ['-C', root, ...a], { encoding: 'utf8' });
  g('init', '-q');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  writeFileSync(join(root, 'a.txt'), 'a\n');
  g('add', '.');
  g('commit', '-q', '-m', 'init');
  const providers = new Map([AGY, CLAUDE].map((id) => [id, prov(id, id === AGY ? 'agent-cli' : 'claude-code')]));
  const dbDir = makeTempDir(join(tmpdir(), 'orbyte-mroute-db-'));
  const recorder = createRecorder(openDatabase({ file: join(dbDir, 'o.sqlite'), backupsDir: join(dbDir, 'b') }).db!);
  const primary = createWorkspace(createWorkspacePolicy(await openWorkspaceRoot(root)));
  const svc = createMissionService({
    workspace: () => primary,
    baseDir: makeTempDir(join(tmpdir(), 'orbyte-mroute-wt-')),
    runnerFor: (ws) =>
      createTaskRunner({
        recorder,
        broker: createApprovalBroker(),
        provider: (id) => providers.get(id)!,
        workspace: () => ws,
        clientFor: (p, ctx) => modelClientFor(p, { reveal: async () => 'unused', ...ctx, resolve: () => ({ file: process.execPath, prefixArgs: [p.kind === 'agent-cli' ? agy : claude] }), passEnv: [/^FAKE_/] }),
      }),
    openWorktree: async (path) => createWorkspace(createWorkspacePolicy(await openWorkspaceRoot(path))),
    taskStatus: (id) => recorder.getTask(id).status,
    confirm: async () => true,
    confirmAction: async () => true,
    providerKind: (id) => providers.get(id)?.kind ?? null,
    recordFallback: (taskId, info) => recorder.append(taskId, { type: 'route.fallback', summary: 'Retried on Claude Code', payload: info }),
  });
  const lines = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
  return { svc, recorder, lines };
}

const until = async (cond: () => boolean, ms = 30_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise((r) => setTimeout(r, 50))) if (cond()) return;
  throw new Error('timed out');
};
const PLAN = {
  title: 'routed',
  routing: ROUTING,
  nodes: [
    { id: 'plan', title: 'Plan', prompt: 'Plan the architecture of the settings page', ownedPaths: ['docs/plan.md'] },
    { id: 'ui', title: 'UI', prompt: 'Restyle the settings page', ownedPaths: ['src/renderer/Settings.tsx'], dependsOn: ['plan'] },
  ],
};

describe('mission service routing (fake CLIs)', () => {
  it('runs each step on its routed provider; an Antigravity failure pauses until "Retry on Claude Code"', async () => {
    const s = await setup();
    expect(s.svc.route(PLAN, CLAUDE).nodes).toMatchObject({ plan: { kind: 'claude-code', effort: 'medium' }, ui: { kind: 'agent-cli', model: 'gemini-4-hydrogen', effort: 'high' } });
    const { missionId } = await s.svc.start(CLAUDE, PLAN);
    await until(() => s.svc.status(missionId).nodes['ui']?.route?.awaitingFallback === true);
    let st = s.svc.status(missionId);
    expect(st.nodes['plan']).toMatchObject({ state: 'done', route: { kind: 'claude-code' } });
    expect(st.nodes['ui']).toMatchObject({ state: 'running', route: { kind: 'agent-cli', fallback: { from: 'agent-cli' } } });
    // Planning ran on claude with --effort medium; the UI step ran on agy with the Hydrogen model and high effort.
    const [first, second] = s.lines();
    expect(first).toMatch(/^claude /);
    expect(first).toContain('"--effort","medium"');
    expect(second).toMatch(/^agy /);
    expect(second).toContain('gemini-4-hydrogen');
    expect(second).toContain('high');
    // Nothing retries by itself.
    await new Promise((r) => setTimeout(r, 300));
    expect(s.lines()).toHaveLength(2);
    // A pending-only override is refused for a paused step with another agent.
    expect(() => s.svc.setNodeAgent(missionId, 'ui', { kind: 'agent-cli' })).toThrow(/only be retried on Claude Code/);
    s.svc.setNodeAgent(missionId, 'ui', { kind: 'claude-code' });
    await until(() => !s.svc.status(missionId).running);
    st = s.svc.status(missionId);
    expect(st.nodes['ui']).toMatchObject({ state: 'done', route: { kind: 'claude-code', source: 'locked', fallback: { from: 'agent-cli' } } });
    expect(s.lines()[2]).toMatch(/^claude /);
    const fb = s.recorder.listTasks().flatMap((t) => s.recorder.events(t.id)).filter((e) => e.type === 'route.fallback');
    expect(fb).toHaveLength(1);
    expect(JSON.parse(fb[0]!.redactedPayloadJson)).toMatchObject({ nodeId: 'ui', missionId, fromKind: 'agent-cli' });
  }, 90_000);

  it('giving up fails the step with the Antigravity error and does not run Claude Code', async () => {
    const s = await setup();
    const { missionId } = await s.svc.start(CLAUDE, { ...PLAN, nodes: [PLAN.nodes[1]!].map((n) => ({ ...n, dependsOn: [] })) });
    await until(() => s.svc.status(missionId).nodes['ui']?.route?.awaitingFallback === true);
    s.svc.setNodeAgent(missionId, 'ui', null);
    await until(() => !s.svc.status(missionId).running);
    expect(s.svc.status(missionId).nodes['ui']).toMatchObject({ state: 'failed', error: 'Agent run failed (Antigravity; not retried)' });
    expect(s.lines().filter((l) => l.startsWith('claude '))).toHaveLength(0);
  }, 90_000);

  it('refuses a plan whose frontend provider is not Antigravity, and overrides on a finished step', async () => {
    const s = await setup();
    await expect(s.svc.start(CLAUDE, { ...PLAN, routing: { ...ROUTING, frontend: { providerId: CLAUDE } } })).rejects.toMatchObject({ code: 'VALIDATION' });
    const { missionId } = await s.svc.start(CLAUDE, { ...PLAN, nodes: [PLAN.nodes[0]!] });
    await until(() => !s.svc.status(missionId).running);
    expect(() => s.svc.setNodeAgent(missionId, 'plan', { kind: 'agent-cli' })).toThrow(/has not started yet/);
  }, 90_000);
});
