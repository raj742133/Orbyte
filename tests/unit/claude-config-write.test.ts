import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createClaudeItem, readClaudeItem, writeClaudeItem } from '../../src/main/skills/claude-config';

describe('Claude pane create and edit', () => {
  const home = mkdtempSync(join(tmpdir(), 'orbyte-cc-home-'));
  const proj = mkdtempSync(join(tmpdir(), 'orbyte-cc-proj-'));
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
});
