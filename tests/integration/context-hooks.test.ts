// OUC-4 on temp files only: the real ~/.claude/settings.json is never touched.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createHookManager, HOOK_MARK, planHookInstall } from '../../src/main/context/hooks';
import { makeTempDir } from '../fixtures/temp-dirs';

function mk(original: string | null) {
  const dir = makeTempDir(join(tmpdir(), 'orbyte-hook-'));
  const settingsPath = join(dir, 'claude', 'settings.json');
  mkdirSync(join(dir, 'claude'));
  if (original !== null) writeFileSync(settingsPath, original);
  return { dir, settingsPath, mgr: createHookManager({ settingsPath, dataDir: join(dir, 'data') }) };
}

describe('OUC-4 hooks installer', () => {
  it('status writes nothing; install then uninstall restores the exact prior bytes (CRLF, odd spacing)', async () => {
    const orig = '{\r\n    "theme":"dark",\r\n  "hooks": {"PreToolUse": []}\r\n}\r\n';
    const { settingsPath, mgr } = mk(orig);
    const s = await mgr.status();
    expect(s.installed).toBe(false);
    expect(readFileSync(settingsPath, 'utf8')).toBe(orig);
    await mgr.install(s.beforeSha);
    const mid = JSON.parse(readFileSync(settingsPath, 'utf8'));
    expect(mid.theme).toBe('dark');
    expect(mid.hooks.PreToolUse).toEqual([]);
    expect(JSON.stringify(mid.hooks.Stop)).toContain(HOOK_MARK);
    expect((await mgr.status()).installed).toBe(true);
    expect((await mgr.uninstall()).restored).toBe('exact');
    expect(readFileSync(settingsPath, 'utf8')).toBe(orig);
  });

  it('a missing settings file is created, then removed on uninstall', async () => {
    const { settingsPath, mgr } = mk(null);
    await mgr.install((await mgr.status()).beforeSha);
    expect(existsSync(settingsPath)).toBe(true);
    await mgr.uninstall();
    expect(existsSync(settingsPath)).toBe(false);
  });

  it('install is refused when the file changed after review; invalid JSON is a conflict and stays untouched', async () => {
    const a = mk('{}');
    const s = await a.mgr.status();
    writeFileSync(a.settingsPath, '{"x":1}');
    await expect(a.mgr.install(s.beforeSha)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(readFileSync(a.settingsPath, 'utf8')).toBe('{"x":1}');
    const b = mk('{ not json');
    expect((await b.mgr.status()).conflict).toBeTruthy();
    expect(readFileSync(b.settingsPath, 'utf8')).toBe('{ not json');
  });

  it('after a later user edit, uninstall removes only our entry and keeps the edit', async () => {
    const { settingsPath, mgr } = mk('{"a":1}');
    await mgr.install((await mgr.status()).beforeSha);
    const cfg = JSON.parse(readFileSync(settingsPath, 'utf8'));
    cfg.b = 2;
    writeFileSync(settingsPath, JSON.stringify(cfg));
    expect((await mgr.uninstall()).restored).toBe('entry-only');
    expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toEqual({ a: 1, b: 2 });
  });

  it('install twice does not duplicate; planner leaves other Stop hooks alone', () => {
    const ex = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'mine' }] }] } });
    const p = planHookInstall(ex, `node "${HOOK_MARK}.cjs"`);
    expect(p.ok && p.state).toBe('absent');
    if (p.ok) {
      expect(JSON.parse(p.after).hooks.Stop).toHaveLength(2);
      const again = planHookInstall(p.after, 'x');
      expect(again.ok && again.state).toBe('installed');
    }
  });

  it('the hook script exits 0 and appends to INBOX only when .orbyte/context exists', async () => {
    const { dir, mgr } = mk(null);
    await mgr.install(null);
    const script = join(dir, 'data', `${HOOK_MARK}.cjs`);
    const proj = makeTempDir(join(tmpdir(), 'orbyte-hook-proj-'));
    expect(spawnSync(process.execPath, [script], { cwd: proj }).status).toBe(0);
    expect(existsSync(join(proj, '.orbyte'))).toBe(false);
    mkdirSync(join(proj, '.orbyte', 'context'), { recursive: true });
    expect(spawnSync(process.execPath, [script], { cwd: proj }).status).toBe(0);
    expect(readFileSync(join(proj, '.orbyte/context/local/INBOX.md'), 'utf8')).toContain('outside Orbyte');
  });
});
