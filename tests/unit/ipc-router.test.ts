// TESTING.md #6: router order — channel → origin → size → validate → authorize → call → validate response.
import { describe, expect, it, vi } from 'vitest';
import { createRouter, originOf, type Handlers } from '../../src/main/ipc/router';
import { CONTEXT_KEYS } from '../../src/main/context/handlers';
import { AppError } from '../../src/main/errors';
import { createRedactor } from '../../src/main/redact';
import { DEFAULT_SETTINGS } from '../../src/shared/schemas/app';
const WEB = { tabs: [], activeTab: null, notice: null };
const GH = () => ({ configured: false, phase: 'idle' as const, login: null, userCode: null, verificationUri: null, error: null });

const ORIGIN = 'app://orbyte/index.html';
const SECRET = 'super-secret-value-123';

function makeHandlers(over: Partial<Handlers> = {}): Handlers {
  return {
    'projects:list': () => [],
    'projects:open': () => ({ id: 'p1', name: null, agents: 0, terminals: 0, previewActive: false }),
    'projects:close': () => ({ closed: false }),
    'app:getInfo': () => ({ version: '0.1.0', platform: 'win32', safeMode: false, safeModeReason: null, startupMs: 1 }),
    'app:setTranslucent': () => ({ applied: false }),
    'app:window': () => ({ ok: true }),
    'app:attention': () => ({ ok: true }),
    'app:checkTools': () => ({ claude: false, agy: false, git: false }), 'app:toolStatus': () => ({ claude: { installed: false, version: null, signedIn: null }, agy: { installed: false, version: null, signedIn: null }, git: { installed: false, version: null } }), 'app:openDocs': () => ({ opened: false }), 'skills:toggles': () => ({ plugins: [], skillOverrides: {}, settingsExists: false }), 'skills:setToggles': () => ({ plugins: [], skillOverrides: {}, settingsExists: false, saved: false }), 'app:installUpdate': () => ({ started: false, note: '' }), 'app:checkUpdate': () => ({ current: '0.1.0', latest: null, newer: false, url: null, note: null }),
    'settings:get': () => DEFAULT_SETTINGS,
    'settings:update': (p) => ({ ...DEFAULT_SETTINGS, ...p }),
    'secrets:status': async () => ({ available: true }),
    'secrets:list': () => [],
    'secrets:store': () => ({ id: '00000000-0000-4000-8000-000000000000', label: 'l', providerId: 'p', createdAt: 1 }),
    'secrets:delete': () => ({ deleted: true }),
    'workspace:open': () => null,
    'workspace:current': () => null,
    'workspace:list': () => ({ entries: [], truncated: false }),
    'workspace:read': () => ({ path: 'a', content: '', encoding: 'utf8', eol: 'lf', hash: 'h', size: 0 }),
    'workspace:readBinary': () => ({ path: 'a', base64: '', size: 0 }),
    'workspace:write': () => ({ hash: 'h', size: 0 }),
    'workspace:mkdir': () => ({ ok: true as const }),
    'workspace:rename': () => ({ ok: true as const }),
    'workspace:delete': () => ({ ok: true as const }),
    'workspace:reveal': () => ({ ok: true as const }),
    'workspace:files': () => ({ files: [], truncated: false }),
    'workspace:search': () => ({ matches: [], truncated: false }),
    'git:status': () => ({ isRepo: false, branch: null, files: [] }),
    'git:diff': () => ({ path: 'a', diff: '', truncated: false }),
    'git:stage': () => ({ ok: true }),
    'git:unstage': () => ({ ok: true }),
    'git:commit': () => ({ ok: true }),
    'git:info': () => ({ isRepo: false, branch: null, upstream: null, ahead: 0, behind: 0, hasCommits: false, remotes: [] }),
    'git:branches': () => ({ branches: [] }),
    'git:checkout': () => ({ ok: true }),
    'git:createBranch': () => ({ ok: true }),
    'git:fetch': () => ({ ok: true, summary: '' }),
    'git:pull': () => ({ ok: true, summary: '' }),
    'git:push': () => ({ ok: true, summary: '' }),
    'git:discard': () => ({ ok: true, discarded: 0, cancelled: false }),
    'git:amend': () => ({ ok: true }),
    'git:undoCommit': () => ({ ok: true }),
    'git:log': () => ({ commits: [] }),
    'git:show': () => ({ hash: 'abc1234', diff: '', truncated: false }),
    'git:blame': () => null,
    'git:graph': () => ({ commits: [] }),
    'git:stashList': () => ({ stashes: [] }),
    'git:stashPush': () => ({ ok: true, summary: '' }),
    'git:stashPop': () => ({ ok: true, summary: '' }),
    'git:stashDrop': () => ({ ok: true, cancelled: false }),
    'git:resolveConflict': () => ({ ok: true }),
    'github:status': GH,
    'github:signIn': GH,
    'github:cancelSignIn': GH,
    'github:signOut': GH,
    'github:clone': () => ({ ok: true as const, cancelled: true, path: null }),
    'notion:status': () => ({ connected: false }),
    'notion:connect': () => ({ connected: false }),
    'notion:disconnect': () => ({ connected: false }),
    'notion:link': () => ({ connected: false }),
    'notion:unlink': () => ({ connected: false }),
    'notion:today': () => ({ dateColumn: null, items: [] }), 'notion:setDone': () => ({ saved: false }), 'notion:add': () => ({ added: true as const, title: 'x', dateColumn: null }),'notion:sync': () => ({ todos: [], created: 0, updated: 0, pulled: 0, skipped: 0 }),
    'github:publishCheck': () => ({ login: null, defaultName: 'x', hasOrigin: false, hasCommits: true, warnings: [] }),
    'github:publish': () => ({ ok: true as const, cancelled: true, url: null }),
    'github:pulls': () => ({ items: [], more: false }),
    'github:issues': () => ({ items: [], more: false }),
    'github:repos': () => ({ items: [] }),
    'github:openUrl': () => ({ ok: true as const }),
    'github:createPull': () => ({ ok: true as const, cancelled: true, url: null }),
    'terminal:create': () => ({ id: 1, pid: 1, shell: 'powershell' }),
    'terminal:write': () => null,
    'terminal:resize': () => null,
    'terminal:kill': () => ({ killed: true, survivors: 0 }),
    'providers:list': () => [],
    'providers:add': () => {
      throw new Error('unused');
    },
    'providers:remove': () => ({ deleted: false }),
    'providers:setEnabled': () => {
      throw new Error('unused');
    },
    'providers:route': () => ({
      taskClass: 'general',
      classifiedBy: 'auto',
      classificationReason: 'x',
      selectedProviderId: null,
      selectedLabel: null,
      isManualOverride: false,
      reason: 'x',
      fallbacks: [],
      excluded: [],
      warnings: [],
      routedBy: 'orbyte',
    }),
    'tasks:list': () => [],
    'tasks:search': () => [],
    'tasks:external': () => [],
    'tasks:searchExternal': () => [],
    'tasks:fork': () => { throw new Error('unused'); },
    'tasks:events': () => [],
    'tasks:export': () => {
      throw new Error('unused');
    },
    'tasks:delete': () => ({ deleted: false }),
    'tasks:rename': () => ({ id: 't', workspaceId: 'w', mode: 'approval-first', status: 'completed', createdAt: 1, updatedAt: 1 }),
    'approvals:pending': () => [],
    'approvals:decide': () => null,
    'approvals:preview': () => ({ path: 'a', base: '', proposed: '', diff: '' }),
    'ide:status': () => ({ enabled: false, port: null, clients: 0, error: null }),
    'ide:selection': () => ({ sent: 0 }),
    'ide:atMention': () => ({ sent: 0 }),
    'ide:pending': () => [],
    'ide:diffPreview': () => ({ path: 'a', base: '', proposed: '', diff: '' }),
    'ide:diffDecide': () => null,
    ...(Object.fromEntries(CONTEXT_KEYS.map((k) => [k, () => { throw new Error('unused'); }])) as unknown as Pick<Handlers, (typeof CONTEXT_KEYS)[number]>),
    'tasks:run': () => {
      throw new Error('unused');
    },
    'tasks:cancel': () => ({ cancelled: false }),
    'preview:start': () => ({ state: 'idle', origin: null, message: null, warnings: [], diagnostics: [], dropped: 0 }), 'preview:stop': () => ({ state: 'idle', origin: null, message: null, warnings: [], diagnostics: [], dropped: 0 }), 'preview:status': () => ({ state: 'idle', origin: null, message: null, warnings: [], diagnostics: [], dropped: 0 }),
    'preview:nav': () => ({ state: 'idle', origin: null, message: null, warnings: [], diagnostics: [], dropped: 0 }),
    'preview:device': () => ({ state: 'idle', origin: null, message: null, warnings: [], diagnostics: [], dropped: 0 }),
    'preview:tab': () => ({ state: 'idle', origin: null, message: null, warnings: [], diagnostics: [], dropped: 0 }),
    'preview:go': () => ({ state: 'idle', origin: null, message: null, warnings: [], diagnostics: [], dropped: 0 }),
    'preview:zoom': () => ({ state: 'idle', origin: null, message: null, warnings: [], diagnostics: [], dropped: 0 }),
    'preview:find': () => ({ state: 'idle', origin: null, message: null, warnings: [], diagnostics: [], dropped: 0 }),
    'preview:devtools': () => ({ state: 'idle', origin: null, message: null, warnings: [], diagnostics: [], dropped: 0 }),
    'preview:shot': () => ({ untrusted: true as const, width: 1, height: 1, mime: 'image/png' as const, dataUrl: 'data:image/png;base64,AA==' }),
    'voice:status': () => ({ state: 'missing' as const, downloadBytes: 0, receivedBytes: 0, error: null }),
    'voice:download': () => ({ state: 'missing' as const, downloadBytes: 0, receivedBytes: 0, error: null }),
    'voice:start': () => ({ state: 'missing' as const, downloadBytes: 0, receivedBytes: 0, error: null }),
    'voice:audio': () => ({}),
    'voice:stop': () => ({ state: 'missing' as const, downloadBytes: 0, receivedBytes: 0, error: null }),
    'voice:cancel': () => ({ state: 'missing' as const, downloadBytes: 0, receivedBytes: 0, error: null }),
    'browser:read': () => ({ url: 'http://localhost/', title: '', text: '', truncated: false }),
    'preview:inspect': () => ({ untrusted: true as const, action: 'text', content: '', truncated: false }),
    'preview:open': () => ({ state: 'idle' as const, origin: null, message: null, warnings: [], diagnostics: [], dropped: 0 }),
    'preview:fullscreen': () => ({ state: 'idle' as const, origin: null, message: null, warnings: [], diagnostics: [], dropped: 0 }),
    'chrome:open': () => ({ running: false, tabs: [], active: null, message: null }),
    'chrome:state': () => ({ running: false, tabs: [], active: null, message: null }),
    'chrome:tab': () => ({ running: false, tabs: [], active: null, message: null }),
    'chrome:go': () => ({ running: false, tabs: [], active: null, message: null }),
    'chrome:nav': () => ({ running: false, tabs: [], active: null, message: null }),
    'chrome:input': () => ({}),
    'chrome:stop': () => ({ running: false, tabs: [], active: null, message: null }),
    'web:state': () => WEB,
    'web:go': () => WEB,
    'web:tab': () => WEB,
    'web:nav': () => WEB,
    'web:bounds': () => ({}),
    'web:clear': () => WEB,
    'missions:check': () => ({ ok: true, order: [], layers: [] }), 'missions:list': () => [], 'missions:review': () => ({ patch: '', truncated: false, changed: [] }), 'missions:apply': () => ({ merged: true as const }), 'missions:discard': () => ({ removed: 0 }), 'missions:start': () => ({ missionId: 'm1' }), 'missions:status': () => ({ missionId: 'm1', running: false, nodes: {} }), 'missions:cancel': () => ({ cancelled: false }), 'missions:route': () => ({ nodes: {} }), 'missions:setNodeAgent': () => ({ missionId: 'm1', running: false, nodes: {} }),
    'scm:draftCommit': () => ({ cancelled: true as const }), 'scm:draftCancel': () => ({ cancelled: false }),
    'proof:run': () => ({ revision: null, dirty: null, startedAt: 1, checks: [], counts: { passed: 0, failed: 0, skipped: 0, unverified: 0 }, verdict: 'incomplete' }),
    'proof:history': () => [],
    'proof:shots': () => [],
    'lint:eslint': () => ({ available: false, problems: [] }),
    'ai:complete': () => ({ text: '', cancelled: false }),
    'ai:completeCancel': () => ({ cancelled: false }),
    'tools:http': () => ({ status: 200, statusText: 'OK', ms: 1, headers: [], body: '', size: 0, truncated: false }),
    'tools:dockerList': () => ({ available: false, containers: [], images: [] }),
    'tools:dockerAct': () => ({ ok: false, output: '' }),
    'tools:sql': () => ({ columns: [], rows: [], truncated: false, tables: [] }),
    'tools:playwright': () => ({ available: false, tests: [] }), 'storage:usage': () => [], 'storage:clean': () => ({ freed: 0, areas: [] }),
    'testing:agyStatus': () => ({ available: false, enabled: false }), 'testing:agySet': () => ({ available: false, enabled: false }),
    'usage:agy': () => ({ available: false }), 'usage:claude': () => ({ available: false }), 'skills:config': () => ({ items: [], truncated: false }), 'skills:readConfig': () => ({ text: '', truncated: false }), 'skills:writeConfig': () => ({ saved: false }), 'skills:createConfig': () => ({ items: [], truncated: false }), 'skills:copyConfig': () => ({ items: [], truncated: false }),
    'skills:list': () => ({ projectAvailable: false, skills: [] }), 'skills:discover': () => ({ skills: [], truncated: false }), 'skills:install': () => ({ projectAvailable: false, skills: [] }), 'skills:setEnabled': () => ({ projectAvailable: false, skills: [] }), 'skills:rollback': () => ({ projectAvailable: false, skills: [] }), 'skills:uninstall': () => ({ projectAvailable: false, skills: [] }),
    'skills:inspect': () => ({ token: '00000000-0000-4000-8000-000000000000', scope: 'machine', owner: 'o', repo: 'r', ref: 'HEAD', sha: 'a'.repeat(40), candidates: [], others: [], warnings: [] }),
    'tasks:undo': () => ({ undone: 0, skipped: 0 }),
    'tasks:compact': () => ({ compacted: false, messages: 0 }),
    ...over,
  };
}

function router(opts: { safe?: boolean; handlers?: Partial<Handlers>; max?: number } = {}) {
  const redactor = createRedactor();
  redactor.register(SECRET);
  return createRouter({
    handlers: makeHandlers(opts.handlers),
    allowedOrigins: ['app://orbyte'],
    isSafeMode: () => opts.safe ?? false,
    redactor,
    maxPayloadBytes: opts.max,
  });
}

describe('originOf', () => {
  it.each([
    ['app://orbyte/index.html', 'app://orbyte'],
    ['APP://ORBYTE/x', 'app://orbyte'],
    ['http://localhost:5173/', 'http://localhost:5173'],
    ['file:///C:/x', null],
    ['not a url', null],
    ['', null],
    [undefined, null],
    [42, null],
  ])('%s → %s', (url, expected) => expect(originOf(url)).toBe(expected));
});

describe('router', () => {
  it('happy path returns validated data', async () => {
    expect(await router()('settings:get', ORIGIN, undefined)).toEqual({ ok: true, data: DEFAULT_SETTINGS });
  });

  it('rejects unknown channels', async () => {
    expect(await router()('fs:readFile', ORIGIN, undefined)).toMatchObject({ ok: false, code: 'UNKNOWN_CHANNEL' });
  });

  it.each([undefined, 'https://evil.example/', 'app://other/', 'file:///C:/index.html', 'null'])('rejects origin %s', async (url) => {
    expect(await router()('settings:get', url, undefined)).toMatchObject({ ok: false, code: 'FORBIDDEN_ORIGIN' });
  });

  it('rejects malformed payloads with VALIDATION', async () => {
    const r = router();
    expect(await r('settings:update', ORIGIN, { theme: 'neon' })).toMatchObject({ ok: false, code: 'VALIDATION' });
    expect(await r('settings:update', ORIGIN, { theme: 'dark', extra: 1 })).toMatchObject({ ok: false, code: 'VALIDATION' });
    expect(await r('settings:get', ORIGIN, { unexpected: true })).toMatchObject({ ok: false, code: 'VALIDATION' });
    expect(await r('secrets:delete', ORIGIN, { id: '../../etc' })).toMatchObject({ ok: false, code: 'VALIDATION' });
  });

  it('rejects oversized payloads before parsing', async () => {
    const handler = vi.fn();
    const r = router({ max: 64, handlers: { 'secrets:store': handler } });
    const res = await r('secrets:store', ORIGIN, { label: 'a', providerId: 'b', value: 'x'.repeat(100) });
    expect(res).toMatchObject({ ok: false, code: 'PAYLOAD_TOO_LARGE' });
    expect(handler).not.toHaveBeenCalled();
  });

  it('treats unserializable payloads as too large', async () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(await router()('settings:update', ORIGIN, cyclic)).toMatchObject({ ok: false, code: 'PAYLOAD_TOO_LARGE' });
  });

  it('blocks write channels in safe mode but allows reads', async () => {
    const r = router({ safe: true });
    expect(await r('settings:update', ORIGIN, { theme: 'dark' })).toMatchObject({ ok: false, code: 'SAFE_MODE' });
    expect(await r('secrets:store', ORIGIN, { label: 'a', providerId: 'b', value: 'v' })).toMatchObject({ ok: false, code: 'SAFE_MODE' });
    expect(await r('settings:get', ORIGIN, undefined)).toMatchObject({ ok: true });
  });

  it('validates approvals:decide and blocks it in safe mode (Phase 4)', async () => {
    const decide = vi.fn(() => null);
    const ok = { taskId: '00000000-0000-4000-8000-000000000001', patchId: '00000000-0000-4000-8000-000000000002', decision: 'approve' };
    const r = router({ handlers: { 'approvals:decide': decide } });
    expect(await r('approvals:decide', ORIGIN, { ...ok, taskId: '../x' })).toMatchObject({ ok: false, code: 'VALIDATION' });
    expect(await r('approvals:decide', ORIGIN, { ...ok, decision: 'apply-and-run' })).toMatchObject({ ok: false, code: 'VALIDATION' });
    expect(await r('approvals:decide', ORIGIN, { ...ok, exec: 'rm -rf /' })).toMatchObject({ ok: false, code: 'VALIDATION' });
    expect(decide).not.toHaveBeenCalled();
    expect(await router({ safe: true, handlers: { 'approvals:decide': decide } })('approvals:decide', ORIGIN, ok)).toMatchObject({ ok: false, code: 'SAFE_MODE' });
    expect(decide).not.toHaveBeenCalled();
    expect(await r('approvals:decide', ORIGIN, ok)).toEqual({ ok: true, data: null });
    expect(decide).toHaveBeenCalledOnce();
  });

  it('validates tasks:run, blocks it in safe mode, and keeps cancel available', async () => {
    const run = vi.fn(() => {
      throw new Error('not reached');
    });
    const ok = { providerId: '00000000-0000-4000-8000-000000000001', prompt: 'fix it' };
    const r = router({ handlers: { 'tasks:run': run } });
    expect(await r('tasks:run', ORIGIN, { ...ok, prompt: '   ' })).toMatchObject({ ok: false, code: 'VALIDATION' });
    expect(await r('tasks:run', ORIGIN, { ...ok, prompt: 'x'.repeat(8001) })).toMatchObject({ ok: false, code: 'VALIDATION' });
    expect(await r('tasks:run', ORIGIN, { ...ok, providerId: 'agy' })).toMatchObject({ ok: false, code: 'VALIDATION' });
    expect(await r('tasks:run', ORIGIN, { ...ok, command: 'C:\\evil.exe' })).toMatchObject({ ok: false, code: 'VALIDATION' });
    expect(await router({ safe: true, handlers: { 'tasks:run': run } })('tasks:run', ORIGIN, ok)).toMatchObject({ ok: false, code: 'SAFE_MODE' });
    expect(run).not.toHaveBeenCalled();
    expect(await router({ safe: true })('tasks:cancel', ORIGIN, { taskId: '00000000-0000-4000-8000-000000000001' })).toEqual({ ok: true, data: { cancelled: false } });
  });

  it('validates tasks:undo and blocks it in safe mode (Phase 5)', async () => {
    const undo = vi.fn(() => ({ undone: 0, skipped: 0 }));
    const id = '00000000-0000-4000-8000-000000000001';
    expect(await router({ handlers: { 'tasks:undo': undo } })('tasks:undo', ORIGIN, { taskId: 'x' })).toMatchObject({ ok: false, code: 'VALIDATION' });
    expect(await router({ safe: true, handlers: { 'tasks:undo': undo } })('tasks:undo', ORIGIN, { taskId: id })).toMatchObject({ ok: false, code: 'SAFE_MODE' });
    expect(undo).not.toHaveBeenCalled();
    expect(await router({ handlers: { 'tasks:undo': undo } })('tasks:undo', ORIGIN, { taskId: id })).toEqual({ ok: true, data: { undone: 0, skipped: 0 } });
  });

  it('validates skills channels, blocks fetch and write in safe mode, keeps list readable (Phase 8)', async () => {
    const list = { projectAvailable: false, skills: [] };
    const spy = vi.fn(() => list);
    const h = { 'skills:install': spy, 'skills:uninstall': spy, 'skills:setEnabled': spy, 'skills:rollback': spy };
    const token = '00000000-0000-4000-8000-000000000000';
    for (const name of ['../x', 'A', 'a/b', 'a\\b', '.hidden', 'con..x', 'x.', '']) {
      expect(await router({ handlers: h })('skills:install', ORIGIN, { token, name })).toMatchObject({ ok: false, code: 'VALIDATION' });
      expect(await router({ handlers: h })('skills:uninstall', ORIGIN, { scope: 'machine', name })).toMatchObject({ ok: false, code: 'VALIDATION' });
    }
    expect(await router({ handlers: h })('skills:install', ORIGIN, { token: 'nope', name: 'ok' })).toMatchObject({ ok: false, code: 'VALIDATION' });
    expect(await router({ handlers: h })('skills:uninstall', ORIGIN, { scope: 'machine', name: 'ok', path: 'C:\\' })).toMatchObject({ ok: false, code: 'VALIDATION' });
    expect(await router({ handlers: h })('skills:inspect', ORIGIN, { source: 'o/r', scope: 'global' })).toMatchObject({ ok: false, code: 'VALIDATION' });
    for (const [ch, req] of [
      ['skills:inspect', { source: 'o/r', scope: 'machine' }],
      ['skills:install', { token, name: 'ok' }],
      ['skills:setEnabled', { scope: 'machine', name: 'ok', enabled: true }],
      ['skills:rollback', { scope: 'machine', name: 'ok' }],
      ['skills:uninstall', { scope: 'machine', name: 'ok' }],
    ] as const) {
      expect(await router({ safe: true, handlers: h })(ch, ORIGIN, req)).toMatchObject({ ok: false, code: 'SAFE_MODE' });
    }
    expect(spy).not.toHaveBeenCalled();
    expect(await router({ safe: true })('skills:list', ORIGIN, undefined)).toEqual({ ok: true, data: list });
  });

  it('I7: context channels reject malformed input and write channels are blocked in safe mode (OUC-1)', async () => {
    const spy = vi.fn(() => ({ ok: true as const }));
    const h = Object.fromEntries(CONTEXT_KEYS.map((k) => [k, spy])) as unknown as Partial<Handlers>;
    const sha = 'a'.repeat(64);
    const bad: [string, unknown][] = [
      ['context:read', { file: '../../etc/passwd' }],
      ['context:read', { file: 'AGENTS.md' }],
      ['context:read', { file: 'PROJECT.md', path: 'C:/x' }],
      ['context:history', { file: 'x.md' }],
      ['context:propose', { file: 'PROJECT.md', content: 'x', baseSha: 'nothex', source: 'user' }],
      ['context:propose', { file: 'PROJECT.md', content: 'x', baseSha: null, source: 'model' }],
      ['context:propose', { file: 'PROJECT.md', content: 'x'.repeat(70 * 1024), baseSha: null, source: 'user' }],
      ['context:propose', { file: 'PROJECT.md', content: 'x', baseSha: null, source: 'user', path: '/tmp/x' }],
      ['context:decide', { proposalId: '', decision: 'approve' }],
      ['context:decide', { proposalId: 'p', decision: 'maybe' }],
      ['context:restore', { file: 'PROJECT.md', sha256: 'short' }],
      ['context:delete', { confirm: false }],
      ['context:delete', {}],
      ['context:init', { seedFromExisting: 'yes' }],
      ['context:draftRun', { providerId: 'p', confirm: false }],
      ['context:draftRun', { providerId: 'p' }],
      ['context:hooksInstall', { beforeSha: null }],
      ['context:hooksInstall', { beforeSha: 'short', confirm: true }],
      ['context:draftInfo', {}],
    ];
    for (const [ch, req] of bad) expect(await router({ handlers: h })(ch as never, ORIGIN, req)).toMatchObject({ ok: false, code: 'VALIDATION' });
    expect(spy).not.toHaveBeenCalled();
    const writes: [string, unknown][] = [
      ['context:init', {}],
      ['context:propose', { file: 'PROJECT.md', content: 'x', baseSha: null, source: 'user' }],
      ['context:decide', { proposalId: 'p', decision: 'approve' }],
      ['context:restore', { file: 'PROJECT.md', sha256: sha }],
      ['context:disable', undefined],
      ['context:delete', { confirm: true }],
      ['context:inboxIngest', undefined],
      ['context:draftRun', { providerId: 'p', confirm: true }],
      ['context:hooksInstall', { beforeSha: null, confirm: true }],
      ['context:hooksUninstall', undefined],
    ];
    for (const [ch, req] of writes) expect(await router({ safe: true, handlers: h })(ch as never, ORIGIN, req)).toMatchObject({ ok: false, code: 'SAFE_MODE' });
    expect(spy).not.toHaveBeenCalled();
    expect(await router({ safe: true, handlers: h })('context:status' as never, ORIGIN, undefined)).not.toMatchObject({ code: 'SAFE_MODE' });
    expect(await router({ safe: true, handlers: h })('context:projectionPlan' as never, ORIGIN, undefined)).not.toMatchObject({ code: 'SAFE_MODE' });
    for (const ch of ['context:outside', 'context:hooksStatus']) expect(await router({ safe: true, handlers: h })(ch as never, ORIGIN, undefined)).not.toMatchObject({ code: 'SAFE_MODE' });
  });

  it('validates missions channels and blocks missions:start in safe mode (Phase 9)', async () => {
    const start = vi.fn(() => ({ missionId: 'm1' }));
    const id = '00000000-0000-4000-8000-000000000000';
    const ok = { title: 't', nodes: [{ id: 'a', title: 'a', prompt: 'p' }] };
    expect(await router({ handlers: { 'missions:start': start } })('missions:start', ORIGIN, { providerId: id, plan: { ...ok, nodes: [{ ...ok.nodes[0], ownedPaths: ['../x'] }] } })).toMatchObject({ ok: false, code: 'VALIDATION' });
    expect(await router({ handlers: { 'missions:start': start } })('missions:start', ORIGIN, { providerId: 'x', plan: ok })).toMatchObject({ ok: false, code: 'VALIDATION' });
    expect(await router({ handlers: { 'missions:start': start } })('missions:start', ORIGIN, { providerId: id, plan: ok, extra: 1 })).toMatchObject({ ok: false, code: 'VALIDATION' });
    expect(await router({ safe: true, handlers: { 'missions:start': start } })('missions:start', ORIGIN, { providerId: id, plan: ok })).toMatchObject({ ok: false, code: 'SAFE_MODE' });
    expect(start).not.toHaveBeenCalled();
    expect(await router({ handlers: { 'missions:start': start } })('missions:start', ORIGIN, { providerId: id, plan: ok })).toMatchObject({ ok: true });
    expect(await router({ handlers: { 'missions:status': () => ({ missionId: 'm1', running: false, nodes: {} }) } })('missions:status', ORIGIN, { missionId: '../x' })).toMatchObject({ ok: false, code: 'VALIDATION' });
  });

  it('validates proof:run and preview:start, blocks them in safe mode, keeps stop/status available (Phase 6)', async () => {
    const proof = vi.fn(() => ({ revision: null, dirty: null, startedAt: 1, checks: [], counts: { passed: 0, failed: 0, skipped: 0, unverified: 0 }, verdict: 'incomplete' as const }));
    expect(await router({ handlers: { 'proof:run': proof } })('proof:run', ORIGIN, { checks: ['rm -rf'] })).toMatchObject({ ok: false, code: 'VALIDATION' });
    expect(await router({ handlers: { 'proof:run': proof } })('proof:run', ORIGIN, { checks: [] })).toMatchObject({ ok: false, code: 'VALIDATION' });
    expect(await router({ safe: true, handlers: { 'proof:run': proof } })('proof:run', ORIGIN, { checks: ['lint'] })).toMatchObject({ ok: false, code: 'SAFE_MODE' });
    expect(proof).not.toHaveBeenCalled();
    // proof:history only reads stored results: allowed in safe mode, but the limit is validated.
    const hist = vi.fn(() => []);
    expect(await router({ handlers: { 'proof:history': hist } })('proof:history', ORIGIN, { limit: 0 })).toMatchObject({ ok: false, code: 'VALIDATION' });
    expect(await router({ handlers: { 'proof:history': hist } })('proof:history', ORIGIN, { limit: 999 })).toMatchObject({ ok: false, code: 'VALIDATION' });
    expect(await router({ handlers: { 'proof:history': hist } })('proof:history', ORIGIN, { cmd: 'x' })).toMatchObject({ ok: false, code: 'VALIDATION' });
    expect(hist).not.toHaveBeenCalled();
    expect(await router({ safe: true, handlers: { 'proof:history': hist } })('proof:history', ORIGIN, { limit: 5 })).toMatchObject({ ok: true });
    expect(hist).toHaveBeenCalledTimes(1);
    const idle = { state: 'idle' as const, origin: null, message: null, warnings: [], diagnostics: [], dropped: 0 };
    const start = vi.fn(() => idle);
    expect(await router({ handlers: { 'preview:start': start } })('preview:start', ORIGIN, { url: 'http://evil/' })).toMatchObject({ ok: false, code: 'VALIDATION' });
    expect(await router({ safe: true, handlers: { 'preview:start': start } })('preview:start', ORIGIN, {})).toMatchObject({ ok: false, code: 'SAFE_MODE' });
    expect(start).not.toHaveBeenCalled();
    expect(await router({ safe: true })('preview:stop', ORIGIN, {})).toEqual({ ok: true, data: idle });
    expect(await router({ safe: true })('preview:status', ORIGIN, {})).toEqual({ ok: true, data: idle });
    expect((await router({ safe: true })('preview:nav', ORIGIN, { action: 'back' })).ok).toBe(true);
    expect((await router({ safe: true })('preview:nav', ORIGIN, { action: 'goto-evil' })).ok).toBe(false);
    expect((await router({ safe: true })('preview:tab', ORIGIN, { action: 'select', id: 1 })).ok).toBe(true);
    expect((await router({ safe: true })('preview:tab', ORIGIN, { action: 'drop-tables' })).ok).toBe(false);
    expect((await router({ safe: true })('preview:go', ORIGIN, { url: '/about' })).ok).toBe(true);
    expect((await router({ safe: true })('preview:go', ORIGIN, { url: '' })).ok).toBe(false);
    expect((await router({ safe: true })('preview:zoom', ORIGIN, { action: 'in' })).ok).toBe(true);
    expect((await router({ safe: true })('preview:zoom', ORIGIN, { action: 'huge' })).ok).toBe(false);
    expect((await router({ safe: true })('preview:find', ORIGIN, { action: 'find', text: 'x' })).ok).toBe(true);
    expect((await router({ safe: true })('preview:find', ORIGIN, { action: 'find', text: 'x'.repeat(201) })).ok).toBe(false);
    expect((await router({ safe: true })('preview:devtools', ORIGIN, { action: 'open' })).ok).toBe(true);
    expect((await router({ safe: true })('preview:devtools', ORIGIN, { action: 'pop' })).ok).toBe(false);
    expect((await router({ safe: true })('preview:shot', ORIGIN, {})).ok).toBe(true);
    expect((await router({ safe: true })('preview:inspect', ORIGIN, { action: 'click', selector: '#go' })).ok).toBe(false);
    expect((await router({ safe: false })('preview:inspect', ORIGIN, { action: 'click', selector: '#go' })).ok).toBe(true);
    expect((await router({ safe: true })('preview:inspect', ORIGIN, { action: 'eval', text: 'x' })).ok).toBe(false);
    expect((await router({ safe: true })('preview:inspect', ORIGIN, { action: 'click', selector: 'x'.repeat(301) })).ok).toBe(false);
    expect((await router({ safe: true })('preview:inspect', ORIGIN, { action: 'type', selector: 'a', text: 'x'.repeat(2001) })).ok).toBe(false);
    expect((await router({ safe: true })('preview:go', ORIGIN, { url: '/x', extra: 1 })).ok).toBe(false);
  });

  it('maps AppError to its code and redacts the message', async () => {
    const r = router({
      handlers: {
        'secrets:delete': () => {
          throw new AppError('NOT_FOUND', `missing ${SECRET}`);
        },
      },
    });
    const res = await r('secrets:delete', ORIGIN, { id: '00000000-0000-4000-8000-000000000000' });
    expect(res).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(JSON.stringify(res)).not.toContain(SECRET);
  });

  it('hides unexpected errors behind INTERNAL', async () => {
    const r = router({
      handlers: {
        'settings:get': () => {
          throw new Error(`db exploded with ${SECRET} at C:/Users/x`);
        },
      },
    });
    const res = await r('settings:get', ORIGIN, undefined);
    expect(res).toEqual({ ok: false, code: 'INTERNAL', message: 'Internal error' });
  });

  it('rejects handler responses that break the contract', async () => {
    const r = router({ handlers: { 'settings:get': () => ({ theme: 'dark', accent: 'blue', leaked: SECRET }) as never } });
    expect(await r('settings:get', ORIGIN, undefined)).toEqual({ ok: false, code: 'INTERNAL', message: 'Internal error' });
  });
});
