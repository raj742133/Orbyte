// Opt-in: talks to the real GitHub (unauthenticated, read-only). Run with ORBYTE_LIVE=1. Installs nothing.
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createSkills } from '../../src/main/skills/installer';
import { makeTempDir } from '../fixtures/temp-dirs';

const LIVE = process.env['ORBYTE_LIVE'] === '1';

describe.runIf(LIVE)('skills: live GitHub', () => {
  it('pins anthropics/skills to a commit and finds skills without writing anything', async () => {
    const machineDir = join(makeTempDir(join(tmpdir(), 'orbyte-skills-live-')), 'skills');
    const skills = createSkills({ workspaceRoot: () => null, machineDir, confirm: async () => false });
    const p = await skills.inspect('anthropics/skills', 'machine');
    expect(p.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(p.candidates.length).toBeGreaterThan(0);
    expect(p.warnings.join('\n')).not.toMatch(/did not state its commit/);
    expect(existsSync(machineDir)).toBe(false);
  }, 120_000);
});
