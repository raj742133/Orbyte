// Gives Antigravity the same browser testing tools as Claude Code (Playwright MCP + Chrome DevTools MCP).
// agy print mode has no per-run MCP flag (agy 1.5.30: `agy --help` lists none), so the servers must be registered in
// agy's own MCP config with `agy mcp add` (stored in ~/.gemini/config/mcp_config.json). That is a lasting change to the
// user's Antigravity setup, so it only happens when the user turns it on in Settings and confirms a dialog, and
// `agy mcp remove` undoes it. The servers hold no secret (stdio, no token), unlike Orbyte's own loopback server.
import { which, spawnStream, allowListEnv } from './process';

export const AGY_SERVER_NAMES = { playwright: 'orbyte-playwright', 'chrome-devtools': 'orbyte-chrome-devtools' } as const;
type ServerEntry = { command: string; args: string[]; env?: Record<string, string> };

async function runAgy(file: string, args: string[]): Promise<{ code: number | null; out: string }> {
  const lines: string[] = [];
  const r = await spawnStream(file, args, { env: allowListEnv(process.env), timeoutMs: 30_000, onLine: (l) => lines.push(l), maxBytes: 256 * 1024 });
  return { code: r.code, out: `${lines.join('\n')}\n${r.stderrTail}` };
}

/** The `agy mcp add` argument lists for the test servers (flags before the name; `--` before the command). Pure. */
export function agyAddArgs(servers: Record<string, unknown>): string[][] {
  const out: string[][] = [];
  for (const [key, name] of Object.entries(AGY_SERVER_NAMES)) {
    const s = servers[key] as ServerEntry | undefined;
    if (!s) continue;
    const env = Object.entries(s.env ?? {}).flatMap(([k, v]) => ['--env', `${k}=${v}`]);
    out.push(['mcp', 'add', ...env, name, '--', s.command, ...s.args]);
  }
  return out;
}

export interface AgyTestToolsStatus {
  /** agy is installed. */
  available: boolean;
  /** Both Orbyte test servers are in agy's MCP config. */
  enabled: boolean;
}

export function createAgyTestTools(deps: { servers: () => Record<string, unknown> | null; confirm: () => Promise<boolean>; resolve?: () => string | null }) {
  const resolve = deps.resolve ?? (() => which('agy'));
  const status = async (): Promise<AgyTestToolsStatus> => {
    const file = resolve();
    if (!file) return { available: false, enabled: false };
    const r = await runAgy(file, ['mcp', 'list']).catch(() => ({ code: null, out: '' }));
    const enabled = Object.values(AGY_SERVER_NAMES).every((n) => r.out.includes(n));
    return { available: true, enabled };
  };
  const set = async (on: boolean): Promise<AgyTestToolsStatus> => {
    const file = resolve();
    if (!file) return { available: false, enabled: false };
    if (on) {
      const servers = deps.servers();
      if (!servers) throw new Error('No Chrome or Edge was found, so the testing tools cannot run.');
      if (!(await deps.confirm())) return status();
      for (const args of agyAddArgs(servers)) {
        const r = await runAgy(file, args);
        if (r.code !== 0) throw new Error(`agy mcp add failed (exit ${r.code ?? 'none'})`);
      }
    } else {
      for (const name of Object.values(AGY_SERVER_NAMES)) await runAgy(file, ['mcp', 'remove', name]).catch(() => undefined);
    }
    return status();
  };
  return { status, set };
}
