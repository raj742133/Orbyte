// Onboarding with missing or signed-out agent CLIs: the main-side check (stubbed resolver and runner, nothing real is
// run) and the renderer's pure decisions (card state, Auto fallback, whether a turn can be sent).
import { describe, expect, it } from 'vitest';
import { agySignedIn, claudeSignedIn, gitConfigSet, readToolStatus, versionOf } from '../../src/main/tool-status';
import { autoRouteState, cliState, gitSetup, INSTALL, usable, type ToolStatus } from '../../src/renderer/src/tool-status';

const ok = (stdout: string) => ({ code: 0, stdout, stderr: '', timedOut: false, truncated: false });
const fail = (stderr: string) => ({ code: 1, stdout: '', stderr, timedOut: false, truncated: false });

describe('readToolStatus (stubbed)', () => {
  it('reports both CLIs missing without running anything', async () => {
    const calls: string[] = [];
    const s = await readToolStatus({ resolve: () => null, exec: async (f) => (calls.push(f), ok('')) });
    expect(s).toEqual({ claude: { installed: false, version: null, signedIn: null }, agy: { installed: false, version: null, signedIn: null }, git: { installed: false, version: null, userName: null, userEmail: null } });
    expect(calls).toEqual([]);
  });
  it('reads versions and sign-in from fixed argv only', async () => {
    const seen: string[] = [];
    const s = await readToolStatus({
      resolve: (n) => `C:/bin/${n}.exe`,
      exec: async (f, args) => {
        seen.push(`${f} ${args.join(' ')}`);
        if (args[0] === '--version') return ok(f.includes('claude') ? '2.1.325 (Claude Code)' : f.includes('agy') ? '1.5.26' : 'git version 2.47.1.windows.1');
        if (args.join(' ') === 'auth status') return ok('{"loggedIn": false, "email": "someone@example.com"}');
        if (args.join(' ') === 'usage --json') return fail('Error: authentication required, run agy to sign in');
        if (args.join(' ') === 'config --get user.name') return ok('Jane Example\n');
        if (args.join(' ') === 'config --get user.email') return { code: 1, stdout: '', stderr: '', timedOut: false, truncated: false };
        return { code: 2, stdout: '', stderr: 'unexpected', timedOut: false, truncated: false };
      },
    });
    expect(s.claude).toEqual({ installed: true, version: '2.1.325', signedIn: false });
    expect(s.agy).toEqual({ installed: true, version: '1.5.26', signedIn: false });
    expect(s.git).toEqual({ installed: true, version: '2.47.1', userName: true, userEmail: false });
    expect(JSON.stringify(s)).not.toContain('example.com'); // the account email never leaves main
    expect(JSON.stringify(s)).not.toContain('Jane'); // nor the git user name: only whether it is set
    expect(seen.sort()).toEqual(['C:/bin/agy.exe --version', 'C:/bin/agy.exe usage --json', 'C:/bin/claude.exe --version', 'C:/bin/claude.exe auth status', 'C:/bin/git.exe --version', 'C:/bin/git.exe config --get user.email', 'C:/bin/git.exe config --get user.name'].sort());
  });
  it('treats a failing runner as unknown, not as signed out', async () => {
    const s = await readToolStatus({ resolve: (n) => (n === 'claude' ? '/usr/bin/claude' : null), exec: async () => { throw new Error('spawn failed'); } });
    expect(s.claude).toEqual({ installed: true, version: null, signedIn: null });
  });
  it('git identity: set, unset, unknown, and fix hints without values', () => {
    expect(gitConfigSet(0, 'Jane\n')).toBe(true);
    expect(gitConfigSet(0, '  \n')).toBe(false);
    expect(gitConfigSet(1, '')).toBe(false);
    expect(gitConfigSet(128, '')).toBeNull();
    expect(gitConfigSet(null, '')).toBeNull();
    const base = { claude: { installed: true, version: null, signedIn: null }, agy: { installed: true, version: null, signedIn: null } };
    expect(gitSetup(null).state).toBe('checking');
    expect(gitSetup({ ...base, git: { installed: false, version: null } })).toMatchObject({ state: 'missing', fixes: [] });
    const id = gitSetup({ ...base, git: { installed: true, version: '2.47', userName: false, userEmail: false } });
    expect(id.state).toBe('identity');
    expect(id.text).toMatch(/user\.name and user\.email are not set/);
    expect(id.fixes).toEqual(['git config --global user.name "Your Name"', 'git config --global user.email "you@example.com"']);
    expect(gitSetup({ ...base, git: { installed: true, version: '2.47', userName: true, userEmail: false } }).fixes).toHaveLength(1);
    expect(gitSetup({ ...base, git: { installed: true, version: '2.47', userName: true, userEmail: true } })).toMatchObject({ state: 'ready', fixes: [] });
    // An older main (or an e2e stub) that does not report identity is not flagged.
    expect(gitSetup({ ...base, git: { installed: true, version: '2.47' } }).state).toBe('ready');
  });
  it('parses the pieces', () => {
    expect(versionOf('claude 2.1.325 (Claude Code)')).toBe('2.1.325');
    expect(versionOf('nothing')).toBeNull();
    expect(claudeSignedIn(0, '{"loggedIn":true}')).toBe(true);
    expect(claudeSignedIn(0, 'garbage')).toBeNull();
    expect(agySignedIn(0, '')).toBe(true);
    expect(agySignedIn(1, 'network unreachable')).toBeNull();
    expect(agySignedIn(1, 'Please sign in')).toBe(false);
  });
});

const T = (claude: Partial<ToolStatus['claude']>, agy: Partial<ToolStatus['agy']>): ToolStatus => ({
  claude: { installed: true, version: '2.1.325', signedIn: true, ...claude },
  agy: { installed: true, version: '1.5.26', signedIn: true, ...agy },
  git: { installed: true, version: '2.47' },
});

describe('onboarding decisions', () => {
  it('card state per CLI', () => {
    expect(cliState(null)).toBe('checking');
    expect(cliState({ installed: false, version: null, signedIn: null })).toBe('missing');
    expect(cliState({ installed: true, version: '1', signedIn: false })).toBe('signed-out');
    expect(cliState({ installed: true, version: '1', signedIn: true })).toBe('ready');
    expect(cliState({ installed: true, version: null, signedIn: null })).toBe('unknown');
    expect(usable({ installed: true, version: null, signedIn: null })).toBe(true);
    expect(usable({ installed: false, version: null, signedIn: null })).toBe(false);
  });
  it('Auto falls back to Claude Code when Antigravity is missing, and is off without Claude Code', () => {
    expect(autoRouteState(T({}, {}))).toEqual({ allowed: true, fallback: false, note: null });
    const noAgy = autoRouteState(T({}, { installed: false, signedIn: null }));
    expect(noAgy).toMatchObject({ allowed: true, fallback: true });
    expect(noAgy.note).toMatch(/not installed: Auto keeps every turn on Claude Code/);
    expect(autoRouteState(T({}, { signedIn: false })).note).toMatch(/not signed in/);
    expect(autoRouteState(T({ installed: false, signedIn: null }, {}))).toMatchObject({ allowed: false, fallback: false });
    expect(autoRouteState(null)).toEqual({ allowed: true, fallback: false, note: null });
  });
  it('shows only the official install commands (verified 2026-12-08)', () => {
    expect(INSTALL.claude.commands.map((c) => c.cmd)).toEqual(['irm https://claude.ai/install.ps1 | iex', 'curl -fsSL https://claude.ai/install.sh | bash', 'npm install -g @anthropic-ai/claude-code@latest']);
    expect(INSTALL.agy.commands.map((c) => c.cmd)).toEqual(['irm https://antigravity.google/cli/install.ps1 | iex', 'curl -fsSL https://antigravity.google/cli/install.sh | bash']);
    expect(INSTALL.claude.signIn).toBe('claude auth login');
  });
});
