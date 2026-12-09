import { mkdir, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverSkills, parseFrontmatter } from '../../src/main/skills/discover';
import { makeTempDir } from '../fixtures/temp-dirs';

let home: string;
let proj: string;
beforeEach(async () => {
  home = makeTempDir(join(tmpdir(), 'orb-home-'));
  proj = makeTempDir(join(tmpdir(), 'orb-proj-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  await rm(proj, { recursive: true, force: true });
});
const skill = async (dir: string, body: string) => {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), body);
};

describe('parseFrontmatter', () => {
  it('reads plain, quoted and block-scalar values', () => {
    expect(parseFrontmatter('---\nname: a\ndescription: "Hello: world"\n---\nbody')).toEqual({ name: 'a', description: 'Hello: world' });
    expect(parseFrontmatter('---\nname: b\ndescription: >\n  one\n  two\n---\n')).toEqual({ name: 'b', description: 'one two' });
    expect(parseFrontmatter('no frontmatter')).toEqual({});
  });
});

describe('discoverSkills', () => {
  it('finds user, project and plugin skills, carries no paths, and dedupes plugin versions', async () => {
    await skill(join(home, 'skills', 'alpha'), '---\nname: alpha\ndescription: User skill\n---\n');
    await skill(join(proj, '.claude', 'skills', 'beta'), '---\ndescription: Project skill\n---\n');
    await skill(join(home, 'plugins', 'cache', 'mkt', 'design', '1.0.0', 'skills', 'gamma'), '---\nname: gamma\ndescription: P\n---\n');
    await skill(join(home, 'plugins', 'cache', 'mkt', 'design', '1.1.0', 'skills', 'gamma'), '---\nname: gamma\ndescription: P\n---\n');
    const r = await discoverSkills({ claudeHome: home, projectRoot: proj });
    expect(r.skills.map((s) => `${s.origin}:${s.plugin ?? ''}:${s.name}`).sort()).toEqual(['plugin:design:gamma', 'project::beta', 'user::alpha']);
    expect(JSON.stringify(r)).not.toContain(home);
    expect(r.truncated).toBe(false);
  });

  it('returns nothing for missing folders and ignores a symlinked SKILL.md', async () => {
    expect((await discoverSkills({ claudeHome: join(home, 'nope'), projectRoot: null })).skills).toEqual([]);
    await mkdir(join(home, 'skills', 'link'), { recursive: true });
    await writeFile(join(home, 'secret.md'), '---\nname: leak\n---\n');
    try {
      await symlink(join(home, 'secret.md'), join(home, 'skills', 'link', 'SKILL.md'));
    } catch {
      return; // symlinks need privileges on some Windows setups
    }
    expect((await discoverSkills({ claudeHome: home, projectRoot: null })).skills).toEqual([]);
  });
});
