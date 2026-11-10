// Read-only probe. Never reads credential files; runs documented CLI commands in a temp cwd.
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const cwd = mkdtempSync(join(tmpdir(), 'orbyte-cc-probe-'));
const run = (a) => {
  try {
    return { out: execFileSync('claude', a, { cwd, encoding: 'utf8', shell: process.platform === 'win32' }), code: 0 };
  } catch (e) {
    return { out: String(e.stdout ?? ''), code: e.status ?? -1 };
  }
};
const version = run(['--version']).out.trim();
const s = run(['auth', 'status', '--json']);
let auth = {};
try { auth = JSON.parse(s.out); } catch { /* not JSON */ }
const help = run(['--help']).out;
const flags = ['--print', '--input-format', '--output-format', '--include-partial-messages', '--resume', '--continue', '--session-id', '--permission-mode', '--allowedTools', '--disallowedTools', '--permission-prompt-tool', '--permission-prompts'];
console.log(JSON.stringify({ version, auth: { loggedIn: auth.loggedIn, authMethod: auth.authMethod, exit: s.code }, flags: Object.fromEntries(flags.map((f) => [f, help.includes(f)])) }, null, 2));
