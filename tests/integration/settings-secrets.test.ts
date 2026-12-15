// TESTING.md #8 + #9: settings and secrets through the real router over real node:sqlite.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRouter, type Handlers } from '../../src/main/ipc/router';
import { backupDatabase, openDatabase, scrubBackups, type OpenResult } from '../../src/main/persistence/db';
import { createTerminalManager, terminalHandlers } from '../../src/main/pty';
import { createRedactor } from '../../src/main/redact';
import { createSecretsService, type Encryptor } from '../../src/main/secrets';
import { providerHandlers } from '../../src/main/providers/handlers';
import { createProviderRegistry } from '../../src/main/providers/registry';
import { createSettingsService } from '../../src/main/settings';
import { agentHandlers, taskListHandlers } from '../../src/main/agent/handlers';
import { createRecorder } from '../../src/main/agent/recorder';
import { createApprovalBroker } from '../../src/main/agent/runtime';
import { createWorkspaceSession, workspaceHandlers } from '../../src/main/workspace-session';
import { CONTEXT_KEYS } from '../../src/main/context/handlers';
import { DEFAULT_SETTINGS } from '../../src/shared/schemas/app';
import { makeTempDir } from '../fixtures/temp-dirs';
const WEB = { tabs: [], activeTab: null, notice: null };
const GH = () => ({ configured: false, phase: 'idle' as const, login: null, userCode: null, verificationUri: null, error: null });

const ORIGIN = 'app://orbyte/index.html';
const PLAINTEXT = 'sk-test-PLAINTEXT-must-never-hit-disk-0123456789';

/** Reversible stand-in for safeStorage; output never contains the input bytes. */
function fakeEncryptor(available = true): Encryptor {
  return {
    isAsyncEncryptionAvailable: async () => available,
    encryptStringAsync: async (s) => Buffer.from(Buffer.from(s, 'utf8').map((b) => b ^ 0xa5)),
    decryptStringAsync: async (b) => ({ result: Buffer.from(b.map((x) => x ^ 0xa5)).toString('utf8'), shouldReEncrypt: false }),
  };
}

const stores: OpenResult[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) {
    try {
      s.db?.close();
    } catch {
      /* closed */
    }
  }
});

function boot(dir = makeTempDir(join(tmpdir(), 'orbyte-int-')), enc = fakeEncryptor(), approve = true) {
  const store = openDatabase({ file: join(dir, 'orbyte.sqlite'), backupsDir: join(dir, 'backups') });
  stores.push(store);
  const redactor = createRedactor();
  const settings = createSettingsService(store.db);
  const asked: string[] = [];
  const secrets = createSecretsService(store.db, enc, redactor, async (action, label) => {
    asked.push(`${action}:${label}`);
    return approve;
  }, Date.now, (id) => scrubBackups(join(dir, 'backups'), id));
  const handlers: Handlers = {
    'projects:list': () => [],
    'projects:open': () => ({ id: 'p1', name: null, agents: 0, terminals: 0, previewActive: false }),
    'projects:close': () => ({ closed: false }),
    'app:getInfo': () => ({ version: '0.0.0', platform: 'test', safeMode: store.safeMode, safeModeReason: null, startupMs: null }),
    'app:setTranslucent': () => ({ applied: false }),
    'app:window': () => ({ ok: true }),
    'app:attention': () => ({ ok: true }),
    'app:checkTools': () => ({ claude: false, agy: false, git: false }), 'app:toolStatus': () => ({ claude: { installed: false, version: null, signedIn: null }, agy: { installed: false, version: null, signedIn: null }, git: { installed: false, version: null } }), 'app:openDocs': () => ({ opened: false }), 'skills:toggles': () => ({ plugins: [], skillOverrides: {}, settingsExists: false }), 'skills:setToggles': () => ({ plugins: [], skillOverrides: {}, settingsExists: false, saved: false }), 'app:installUpdate': () => ({ started: false, note: '' }), 'app:checkUpdate': () => ({ current: '0.1.0', latest: null, newer: false, url: null, note: null }),
    'settings:get': () => settings.get(),
    'settings:update': (p) => settings.update(p),
    'secrets:status': () => secrets.status(),
    'secrets:list': () => secrets.list(),
    'secrets:store': (r) => secrets.store(r),
    'secrets:delete': ({ id }) => secrets.remove(id),
    'github:status': GH,
    'github:signIn': GH,
    'github:cancelSignIn': GH,
    'github:signOut': GH,
    'github:repos': () => ({ items: [] }),
    'github:openUrl': () => ({ ok: true as const }),
    'github:clone': () => ({ ok: true as const, cancelled: true, path: null }),
    'notion:status': () => ({ connected: false }),
    'notion:connect': () => ({ connected: false }),
    'notion:disconnect': () => ({ connected: false }),
    'notion:link': () => ({ connected: false }),
    'notion:unlink': () => ({ connected: false }),
    'notion:today': () => ({ dateColumn: null, items: [] }), 'notion:setDone': () => ({ saved: false }), 'notion:add': () => ({ added: true as const, title: 'x', dateColumn: null }),'notion:sync': () => ({ todos: [], created: 0, updated: 0, pulled: 0, skipped: 0 }),
    ...providerHandlers(createProviderRegistry(store.db, (id) => secrets.list().some((s) => s.id === id))),
    ...agentHandlers(createRecorder(store.db, { redactor }), createApprovalBroker()),
    ...taskListHandlers(createRecorder(store.db, { redactor }), () => null),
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
    'ide:status': () => ({ enabled: false, port: null, clients: 0, error: null }),
    'ide:selection': () => ({ sent: 0 }),
    'ide:atMention': () => ({ sent: 0 }),
    'ide:pending': () => [],
    'ide:diffPreview': () => ({ path: 'a', base: '', proposed: '', diff: '' }),
    'ide:diffDecide': () => null,
    ...(Object.fromEntries(CONTEXT_KEYS.map((k) => [k, () => { throw new Error('unused'); }])) as unknown as Pick<Handlers, (typeof CONTEXT_KEYS)[number]>),
    ...workspaceHandlers(createWorkspaceSession(), async () => null),
    ...terminalHandlers(createTerminalManager({ sink: { data: () => undefined, exit: () => undefined }, redactor: createRedactor(), cwd: () => null })),
  };
  const call = createRouter({ handlers, allowedOrigins: ['app://orbyte'], isSafeMode: () => store.safeMode, redactor });
  return { dir, store, secrets, redactor, asked, call: (c: string, p?: unknown) => call(c, ORIGIN, p) };
}

describe('settings persistence', () => {
  it('defaults, round-trips, and survives a restart', async () => {
    const a = boot();
    expect(await a.call('settings:get')).toEqual({ ok: true, data: DEFAULT_SETTINGS });
    expect(await a.call('settings:update', { theme: 'light', accent: 'teal' })).toEqual({ ok: true, data: { theme: 'light', accent: 'teal', autoDraft: true, autoFetch: true, githubClientId: '', ideBridge: true, leanChat: true, autoCompact: true, compactAt: 75, voiceCommands: true, voiceKey: 'Ctrl+Alt+Space', extensions: {}, editor: { wordWrap: false, minimap: false, fontSize: 13, tabSize: 2, autoSave: 'off', stickyScroll: true } } });
    a.store.db!.close();
    stores.length = 0;

    const b = boot(a.dir);
    expect(await b.call('settings:get')).toEqual({ ok: true, data: { theme: 'light', accent: 'teal', autoDraft: true, autoFetch: true, githubClientId: '', ideBridge: true, leanChat: true, autoCompact: true, compactAt: 75, voiceCommands: true, voiceKey: 'Ctrl+Alt+Space', extensions: {}, editor: { wordWrap: false, minimap: false, fontSize: 13, tabSize: 2, autoSave: 'off', stickyScroll: true } } });
  });

  it('rejects invalid values and leaves stored settings unchanged', async () => {
    const a = boot();
    await a.call('settings:update', { theme: 'dark' });
    for (const bad of [{ theme: 'neon' }, { accent: 'chartreuse' }, { theme: 'dark', fontSize: 99 }, 'dark', null, []]) {
      expect(await a.call('settings:update', bad)).toMatchObject({ ok: false, code: 'VALIDATION' });
    }
    expect(await a.call('settings:get')).toEqual({ ok: true, data: { theme: 'dark', accent: 'blue', autoDraft: true, autoFetch: true, githubClientId: '', ideBridge: true, leanChat: true, autoCompact: true, compactAt: 75, voiceCommands: true, voiceKey: 'Ctrl+Alt+Space', extensions: {}, editor: { wordWrap: false, minimap: false, fontSize: 13, tabSize: 2, autoSave: 'off', stickyScroll: true } } });
  });

  it('falls back to defaults when a stored row is tampered with', async () => {
    const a = boot();
    a.store.db!.prepare("INSERT INTO settings VALUES ('theme', '\"<script>\"', 1), ('accent', 'not json', 1), ('evil', '1', 1)").run();
    expect(await a.call('settings:get')).toEqual({ ok: true, data: DEFAULT_SETTINGS });
  });
});

describe('secrets', () => {
  it('stores only ciphertext; plaintext is absent from every DB file', async () => {
    const a = boot();
    const res = await a.call('secrets:store', { label: 'Test key', providerId: 'test', value: PLAINTEXT });
    expect(res).toMatchObject({ ok: true, data: { label: 'Test key', providerId: 'test' } });
    expect(JSON.stringify(res)).not.toContain(PLAINTEXT);

    const list = await a.call('secrets:list');
    expect(list.ok && list.data).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain(PLAINTEXT);
    expect(JSON.stringify(list)).not.toMatch(/cipher/i);

    a.store.db!.close();
    stores.length = 0;
    for (const f of readdirSync(a.dir, { recursive: true, withFileTypes: true })) {
      if (!f.isFile()) continue;
      const bytes = readFileSync(join(f.parentPath, f.name));
      expect(bytes.includes(Buffer.from(PLAINTEXT, 'utf8')), f.name).toBe(false);
    }
  });

  it('main-process reveal decrypts and the value is then redacted from errors', async () => {
    const a = boot();
    const res = await a.call('secrets:store', { label: 'k', providerId: 'p', value: PLAINTEXT });
    if (!res.ok) throw new Error('store failed');
    expect(await a.secrets.reveal((res.data as { id: string }).id)).toBe(PLAINTEXT);
    expect(a.redactor.redact(`401 for ${PLAINTEXT}`)).not.toContain(PLAINTEXT);
  });

  it('refuses to store when OS encryption is unavailable (no plaintext fallback)', async () => {
    const a = boot(undefined, fakeEncryptor(false));
    expect(await a.call('secrets:status')).toEqual({ ok: true, data: { available: false } });
    expect(await a.call('secrets:store', { label: 'k', providerId: 'p', value: PLAINTEXT })).toMatchObject({ ok: false, code: 'SECRETS_UNAVAILABLE' });
    expect(await a.call('secrets:list')).toEqual({ ok: true, data: [] });
  });

  it('deletes by id', async () => {
    const a = boot();
    const res = await a.call('secrets:store', { label: 'k', providerId: 'p', value: PLAINTEXT });
    const id = res.ok ? (res.data as { id: string }).id : '';
    expect(await a.call('secrets:delete', { id })).toEqual({ ok: true, data: { deleted: true } });
    expect(await a.call('secrets:delete', { id })).toEqual({ ok: true, data: { deleted: false } });
    expect(await a.call('secrets:list')).toEqual({ ok: true, data: [] });
    expect(a.asked).toEqual(['store:k', 'delete:k']); // the second delete found nothing, so nobody was asked
  });

  it('a declined confirmation stores nothing and deletes nothing', async () => {
    const a = boot();
    const res = await a.call('secrets:store', { label: 'keep', providerId: 'p', value: PLAINTEXT });
    const id = res.ok ? (res.data as { id: string }).id : '';
    a.store.db!.close();
    stores.length = 0;

    const b = boot(a.dir, fakeEncryptor(), false);
    expect(await b.call('secrets:store', { label: 'new', providerId: 'p', value: 'sk-declined-0123456789' })).toMatchObject({ ok: false, code: 'PERMISSION_DENIED' });
    expect(await b.call('secrets:delete', { id })).toMatchObject({ ok: false, code: 'PERMISSION_DENIED' });
    const list = await b.call('secrets:list');
    expect(list.ok && (list.data as { label: string }[]).map((s) => s.label)).toEqual(['keep']);
    expect(b.asked).toEqual(['store:new', 'delete:keep']);
  });

  it('a secret saved in an earlier run is redacted from startup, before any reveal', async () => {
    const SHAPELESS = 'correct horse battery staple 4417'; // matches no built-in pattern; only registration catches it
    const a = boot();
    await a.call('secrets:store', { label: 'k', providerId: 'p', value: SHAPELESS });
    a.store.db!.close();
    stores.length = 0;

    const b = boot(a.dir);
    expect(b.redactor.redact(`pw ${SHAPELESS}`)).toContain(SHAPELESS); // fresh redactor knows nothing yet
    expect(await b.secrets.registerAll()).toBe(1);
    expect(b.redactor.redact(`pw ${SHAPELESS}`)).not.toContain(SHAPELESS);
  });

  it('a deleted secret leaves no ciphertext in the DB or WAL files', async () => {
    const a = boot();
    const res = await a.call('secrets:store', { label: 'k', providerId: 'p', value: PLAINTEXT });
    const id = res.ok ? (res.data as { id: string }).id : '';
    const cipherB64 = (a.store.db!.prepare('SELECT ciphertext_b64 FROM secret_refs WHERE id = ?').get(id) as { ciphertext_b64: string }).ciphertext_b64;
    expect(await a.call('secrets:delete', { id })).toEqual({ ok: true, data: { deleted: true } });
    a.store.db!.close();
    stores.length = 0;
    const needle = Buffer.from(cipherB64, 'utf8');
    let scanned = 0;
    for (const f of readdirSync(a.dir, { recursive: true, withFileTypes: true })) {
      if (!f.isFile()) continue;
      scanned++;
      expect(readFileSync(join(f.parentPath, f.name)).includes(needle), f.name).toBe(false);
    }
    expect(scanned).toBeGreaterThan(0);
  });

  it('deleting a secret also scrubs it from every backup, and keeps the other secrets there', async () => {
    const a = boot();
    const keep = await a.call('secrets:store', { label: 'keep', providerId: 'p', value: 'sk-keep-0123456789-abcdefghij' });
    const gone = await a.call('secrets:store', { label: 'gone', providerId: 'p', value: PLAINTEXT });
    const keepId = keep.ok ? (keep.data as { id: string }).id : '';
    const id = gone.ok ? (gone.data as { id: string }).id : '';
    const db = a.store.db!;
    const cipherB64 = (db.prepare('SELECT ciphertext_b64 FROM secret_refs WHERE id = ?').get(id) as { ciphertext_b64: string }).ciphertext_b64;
    const file = join(a.dir, 'orbyte.sqlite');
    const b1 = backupDatabase(db, file, join(a.dir, 'backups'), 1, 1);
    const b2 = backupDatabase(db, file, join(a.dir, 'backups'), 2, 1);
    for (const b of [b1, b2]) expect(readFileSync(b).includes(Buffer.from(cipherB64, 'utf8')), 'precondition').toBe(true);

    expect(await a.call('secrets:delete', { id })).toEqual({ ok: true, data: { deleted: true } });
    expect(readdirSync(join(a.dir, 'backups')).filter((f) => !f.endsWith('.bak'))).toEqual([]); // no stray -wal/-shm
    for (const b of [b1, b2]) {
      expect(readFileSync(b).includes(Buffer.from(cipherB64, 'utf8')), b).toBe(false);
      const copy = new DatabaseSync(b, { readOnly: true });
      const ids = (copy.prepare('SELECT id FROM secret_refs').all() as { id: string }[]).map((r) => r.id);
      copy.close();
      expect(ids).toEqual([keepId]);
    }
  });
});

describe('startup health check', () => {
  it('checks a damaged DB read-only: the file is not modified and no journal is created', () => {
    const dir = makeTempDir(join(tmpdir(), 'orbyte-int-'));
    const file = join(dir, 'orbyte.sqlite');
    const garbage = Buffer.concat([Buffer.from('SQLite format 3\0', 'latin1'), Buffer.alloc(4080, 0x5a)]);
    writeFileSync(file, garbage);
    const store = openDatabase({ file, backupsDir: join(dir, 'backups') });
    stores.push(store);
    expect(store.safeMode).toBe(true);
    store.db?.close();
    stores.length = 0;
    expect(readFileSync(file).equals(garbage)).toBe(true);
    expect(readdirSync(dir).filter((n) => /-(wal|journal)$/.test(n))).toEqual([]);
  });
});
