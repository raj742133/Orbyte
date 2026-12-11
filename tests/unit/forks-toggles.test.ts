// Forked chats nest under their parent; Claude Code plugin/skill switches write only enabledPlugins / skillOverrides,
// after a confirm, with a backup of the previous settings.json.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeTempDir } from '../fixtures/temp-dirs';
import { forkRows, parentsOf } from '../../src/renderer/src/forks';
import { applyToggles, describeToggles, readClaudeToggles, setClaudeToggles } from '../../src/main/skills/claude-config';
import { skillKey } from '../../src/renderer/src/claude-skill-key';

const c = (id: string, title: string, createdAt: number) => ({ id, title, createdAt });

describe('forkRows', () => {
  it('puts forks under their parent with depth and counts (stored link or fork title)', () => {
    const list = [c('a', 'Fix login', 1), c('b', 'Other', 2), c('f1', 'Fork of Fix login', 3), c('f2', 'renamed fork', 4), c('f3', 'Fork of renamed fork', 5)];
    const rows = forkRows(list, { f2: 'a' });
    expect(rows.map((r) => [r.chat.id, r.depth, r.parent?.id ?? null, r.forks])).toEqual([
      ['a', 0, null, 2],
      ['f1', 1, 'a', 0],
      ['f2', 1, 'a', 1],
      ['f3', 2, 'f2', 0],
      ['b', 0, null, 0],
    ]);
  });
  it('keeps a fork whose parent is not listed at the top level, and ignores cycles', () => {
    expect(forkRows([c('f', 'Fork of gone', 2)], {}).map((r) => [r.chat.id, r.depth, r.parent])).toEqual([['f', 0, null]]);
    const p = parentsOf([c('x', 'x', 1), c('y', 'y', 2)], { x: 'y', y: 'x' });
    expect(p.size).toBeLessThan(2);
    expect(forkRows([c('x', 'x', 1), c('y', 'y', 2)], { x: 'y', y: 'x' })).toHaveLength(2);
  });
});

describe('Claude Code toggles', () => {
  it('skill keys match Claude Code (plugin skills are qualified)', () => {
    expect(skillKey({ origin: 'plugin', plugin: 'code-review', name: 'code-review' })).toBe('code-review:code-review');
    expect(skillKey({ origin: 'user', name: 'baton' })).toBe('baton');
  });
  it('applies only enabledPlugins and skillOverrides', () => {
    const before = { model: 'opus', hooks: { Stop: [] }, enabledPlugins: { 'a@m': true }, skillOverrides: { old: 'off', keep: 'name-only' } };
    const after = applyToggles(before, { plugins: { 'a@m': false, 'b@m': true }, skills: { old: 'on', 'p:s': 'off' } });
    expect(after).toEqual({ model: 'opus', hooks: { Stop: [] }, enabledPlugins: { 'a@m': false, 'b@m': true }, skillOverrides: { keep: 'name-only', 'p:s': 'off' } });
    expect(applyToggles({ skillOverrides: { x: 'off' } }, { skills: { x: 'on' } })).toEqual({});
    expect(describeToggles({ plugins: { 'a@m': false } })).toMatch(/Turn off plugin/);
  });
  it('asks first, backs up, and writes; Cancel writes nothing', async () => {
    const home = join(makeTempDir(join(tmpdir(), 'orbyte-cc-')), '.claude');
    mkdirSync(join(home, 'plugins'), { recursive: true });
    const original = JSON.stringify({ model: 'opus', enabledPlugins: { 'code-review@official': true } }, null, 2);
    writeFileSync(join(home, 'settings.json'), original);
    writeFileSync(join(home, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'code-review@official': [{}], 'watch@video': [{}] } }));

    const t = await readClaudeToggles(home);
    expect(t.plugins.map((p) => [p.id, p.enabled])).toEqual([['code-review@official', true], ['watch@video', false]]);

    const no = await setClaudeToggles(home, { plugins: { 'code-review@official': false } }, async () => false);
    expect(no.saved).toBe(false);
    expect(readFileSync(join(home, 'settings.json'), 'utf8')).toBe(original);
    expect(existsSync(join(home, 'settings.json.orbyte-backup'))).toBe(false);

    let asked = '';
    const yes = await setClaudeToggles(home, { plugins: { 'code-review@official': false }, skills: { 'watch:watch': 'off' } }, async (d) => ((asked = d), true));
    expect(asked).toMatch(/code-review@official/);
    expect(asked).toMatch(/orbyte-backup/);
    expect(yes.saved).toBe(true);
    expect(readFileSync(join(home, 'settings.json.orbyte-backup'), 'utf8')).toBe(original);
    const now = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8')) as Record<string, unknown>;
    expect(now).toEqual({ model: 'opus', enabledPlugins: { 'code-review@official': false }, skillOverrides: { 'watch:watch': 'off' } });
    expect(yes.skillOverrides).toEqual({ 'watch:watch': 'off' });
  });
  it('refuses to touch a settings file that is not valid JSON', async () => {
    const home = makeTempDir(join(tmpdir(), 'orbyte-cc-'));
    writeFileSync(join(home, 'settings.json'), '{ broken');
    await expect(setClaudeToggles(home, { plugins: { 'a@m': true } }, async () => true)).rejects.toThrow(/not valid JSON/);
    expect(readFileSync(join(home, 'settings.json'), 'utf8')).toBe('{ broken');
  });
});
