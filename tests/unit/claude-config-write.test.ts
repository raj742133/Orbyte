import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { copyClaudeItem, createClaudeItem, readClaudeItem, writeClaudeItem } from '../../src/main/skills/claude-config';
import { makeTempDir } from '../fixtures/temp-dirs';

describe('Claude pane create and edit', () => {
  const home = makeTempDir(join(tmpdir(), 'orbyte-cc-home-'));
  const proj = makeTempDir(join(tmpdir(), 'orbyte-cc-proj-'));
  const roots = { claudeHome: home, projectRoot: proj };

  it('creates items from templates in the right place and never overwrites', async () => {
    const list = await createClaudeItem(roots, { kind: 'agent', scope: 'user', name: 'reviewer' });
    expect(list.items.some((i) => i.kind === 'agent' && i.origin === 'user' && i.name === 'reviewer')).toBe(true);
    await createClaudeItem(roots, { kind: 'command', scope: 'project', name: 'ship' });
    expect(readFileSync(join(proj, '.claude', 'commands', 'ship.md'), 'utf8')).toContain('$ARGUMENTS');
    await createClaudeItem(roots, { kind: 'skill', scope: 'user', name: 'deploy' });
    expect(readFileSync(join(home, 'skills', 'deploy', 'SKILL.md'), 'utf8')).toContain('name: deploy');
    await expect(createClaudeItem(roots, { kind: 'agent', scope: 'user', name: 'reviewer' })).rejects.toThrow(/already exists/);
    await expect(createClaudeItem(roots, { kind: 'agent', scope: 'user', name: '../x' })).rejects.toThrow(/lowercase/);
  });

  it('saves edits to a listed item, and refuses unknown ids', async () => {
    const list = await createClaudeItem(roots, { kind: 'rule', scope: 'project', name: 'style' });
    const item = list.items.find((i) => i.kind === 'rule' && i.name === 'rules/style')!;
    await writeClaudeItem(item.id, '# style\nUse tabs.\n');
    expect((await readClaudeItem(item.id)).text).toBe('# style\nUse tabs.\n');
    await expect(writeClaudeItem('rule:user::nope', 'x')).rejects.toThrow(/no longer listed/);
  });

  it('copies items between you and the project without overwriting', async () => {
    const list = await createClaudeItem(roots, { kind: 'skill', scope: 'user', name: 'porter' });
    const item = list.items.find((i) => i.kind === 'skill' && i.origin === 'user' && i.name === 'porter')!;
    const after = await copyClaudeItem(roots, item.id, 'project');
    expect(readFileSync(join(proj, '.claude', 'skills', 'porter', 'SKILL.md'), 'utf8')).toContain('name: porter');
    expect(after.items.some((i) => i.kind === 'skill' && i.origin === 'project' && i.name === 'porter')).toBe(true);
    await expect(copyClaudeItem(roots, item.id, 'project')).rejects.toThrow(/already there/);
  });

  it('lists settings files and only saves valid JSON objects', async () => {
    mkdirSync(join(proj, '.claude'), { recursive: true });
    writeFileSync(join(proj, '.claude', 'settings.json'), '{"model":"x"}');
    const { discoverClaudeConfig } = await import('../../src/main/skills/claude-config');
    const s = (await discoverClaudeConfig(roots)).items.find((i) => i.kind === 'settings' && i.origin === 'project')!;
    expect(s.name).toBe('.claude/settings.json');
    await expect(writeClaudeItem(s.id, '[1]')).rejects.toThrow(/JSON object/);
    await expect(copyClaudeItem(roots, s.id, 'user')).rejects.toThrow(/not copied/);
    await writeClaudeItem(s.id, '{"model":"y"}');
    expect(readFileSync(join(proj, '.claude', 'settings.json'), 'utf8')).toBe('{"model":"y"}');
  });
});
