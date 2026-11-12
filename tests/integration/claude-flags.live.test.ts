// Opt-in live check (ORBYTE_LIVE=1): every flag the Claude adapter passes must appear in the installed CLI's --help.
// Offline CI skips it. It runs `claude --help` only; no model call, no quota, no credentials.
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const LIVE = process.env['ORBYTE_LIVE'] === '1';

/** Flags claude-code.ts passes today. Keep in sync with the args array there. */
const USED = ['-p', '--output-format', '--verbose', '--permission-mode', '--allowedTools', '--model', '--effort', '--resume'];

describe.runIf(LIVE)('installed Claude CLI capabilities (live, opt-in)', () => {
  it('lists every flag Orbyte passes, never offers the bypass flags to the adapter', () => {
    const help = execFileSync('claude', ['--help'], { encoding: 'utf8', shell: process.platform === 'win32', timeout: 30_000 });
    for (const f of USED) expect(help, `missing ${f}`).toContain(f);
    expect(USED).not.toContain('--dangerously-skip-permissions');
    expect(USED).not.toContain('--allow-dangerously-skip-permissions');
  });
});
