// Onboarding: whether Claude Code, the Antigravity CLI and git are installed, their versions, and whether the two agent
// CLIs are signed in. Only fixed argv is run against the resolved absolute executables (never a shell), with short
// timeouts. Sign-in is read from each CLI's own answer: `claude auth status` (JSON, only `loggedIn` is kept; the email and
// org it also prints never leave this file) and `agy usage --json` (agy 1.5.26 has no status command; exit 0 means its own
// sign-in works). Nothing is installed or signed in from here.
import { run, which } from './process';

export interface CliStatus {
  installed: boolean;
  version: string | null;
  /** null: not installed, or the CLI did not say. */
  signedIn: boolean | null;
}
export interface ToolStatus {
  claude: CliStatus;
  agy: CliStatus;
  /** userName / userEmail: whether git has them configured (commits need both). Only true/false/unknown leaves main,
   *  never the values themselves. null = git missing or the check failed. */
  git: { installed: boolean; version: string | null; userName: boolean | null; userEmail: boolean | null };
}

/** Pure: `git config --get <key>` exits 0 with the value when set, 1 when unset; anything else is unknown. */
export function gitConfigSet(code: number | null, stdout: string): boolean | null {
  if (code === 0) return stdout.trim().length > 0;
  return code === 1 ? false : null;
}

type Exec = typeof run;
interface Deps {
  resolve?: (name: string) => string | null;
  exec?: Exec;
}

const VERSION = /\d+\.\d+(?:\.\d+)?/;
/** Pure: the first x.y[.z] in a `--version` line. */
export const versionOf = (out: string): string | null => VERSION.exec(out)?.[0] ?? null;

/** Pure: `claude auth status` prints JSON with `loggedIn`. Anything else is "unknown". */
export function claudeSignedIn(code: number | null, stdout: string): boolean | null {
  try {
    const v = JSON.parse(stdout.trim()) as { loggedIn?: unknown };
    if (typeof v.loggedIn === 'boolean') return v.loggedIn;
  } catch {
    /* not JSON */
  }
  return code === 0 ? null : /not (logged|signed) in|loggedIn":\s*false/i.test(stdout) ? false : null;
}

/** Pure: `agy usage --json` exits 0 when signed in; an auth message means signed out; anything else is unknown. */
export function agySignedIn(code: number | null, text: string): boolean | null {
  if (code === 0) return true;
  return /auth|sign ?in|log ?in|credential|unauthenticated/i.test(text) ? false : null;
}

async function version(exec: Exec, file: string): Promise<string | null> {
  try {
    const r = await exec(file, ['--version'], { timeoutMs: 8000, maxBuffer: 16 * 1024 });
    return r.code === 0 ? versionOf(`${r.stdout} ${r.stderr}`) : null;
  } catch {
    return null;
  }
}

export async function readToolStatus(deps: Deps = {}): Promise<ToolStatus> {
  const resolve = deps.resolve ?? which;
  const exec = deps.exec ?? run;
  const claude = resolve('claude');
  const agy = resolve('agy');
  const git = resolve('git');
  const claudeAuth = async (): Promise<boolean | null> => {
    if (!claude) return null;
    try {
      const r = await exec(claude, ['auth', 'status'], { timeoutMs: 10_000, maxBuffer: 64 * 1024 });
      return claudeSignedIn(r.code, r.stdout);
    } catch {
      return null;
    }
  };
  const agyAuth = async (): Promise<boolean | null> => {
    if (!agy) return null;
    try {
      const r = await exec(agy, ['usage', '--json'], { timeoutMs: 20_000, maxBuffer: 256 * 1024 });
      return r.timedOut ? null : agySignedIn(r.code, `${r.stderr} ${r.stdout}`.slice(0, 4000));
    } catch {
      return null;
    }
  };
  // Commit identity: read-only `git config --get` (global/system scope as seen from main's working directory).
  const gitConfig = async (key: 'user.name' | 'user.email'): Promise<boolean | null> => {
    if (!git) return null;
    try {
      const r = await exec(git, ['config', '--get', key], { timeoutMs: 8000, maxBuffer: 16 * 1024 });
      return r.timedOut ? null : gitConfigSet(r.code, r.stdout);
    } catch {
      return null;
    }
  };
  const [cv, av, gv, cs, as, gn, ge] = await Promise.all([
    claude ? version(exec, claude) : null,
    agy ? version(exec, agy) : null,
    git ? version(exec, git) : null,
    claudeAuth(),
    agyAuth(),
    gitConfig('user.name'),
    gitConfig('user.email'),
  ]);
  return {
    claude: { installed: !!claude, version: cv, signedIn: cs },
    agy: { installed: !!agy, version: av, signedIn: as },
    git: { installed: !!git, version: gv, userName: gn, userEmail: ge },
  };
}
