// Browser testing tools that ship with Orbyte: Playwright MCP (@playwright/mcp) and Chrome DevTools MCP
// (chrome-devtools-mcp), both installed as app dependencies. They are attached to a Claude Code run only when the user's
// message asks for testing, so ordinary chat turns do not carry their ~40 tool schemas. Each runs as a stdio MCP server
// under Electron's own Node (ELECTRON_RUN_AS_NODE), with a throwaway browser profile (--isolated), headless, never the
// user's own Chrome profile. Pages they open are untrusted content, like every other page. Flags checked against
// `--help` of @playwright/mcp 0.0.87 and chrome-devtools-mcp 1.16.0.
import { existsSync } from 'node:fs';
import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

export const PLAYWRIGHT_SERVER = 'playwright';
export const DEVTOOLS_SERVER = 'chrome-devtools';
/** Permission rules that allow every tool of the two servers (a bare `mcp__<server>` rule covers the whole server). */
export const TEST_TOOL_RULES = [`mcp__${PLAYWRIGHT_SERVER}`, `mcp__${DEVTOOLS_SERVER}`] as const;

/** Messages that ask for testing or browser debugging. The prompt is untrusted and only selects this fixed switch. */
export const TEST_REQUEST =
  /\b(test(?:s|ing|ed)?|e2e|end[- ]to[- ]end|playwright|devtools|dev ?tools|lighthouse|perf(?:ormance)? (?:trace|audit)|console (?:errors?|logs?)|network requests?|smoke[- ]test|qa|repro(?:duce)?|debug (?:the )?(?:page|ui|site|app|layout|browser))\b/i;

export function wantsTestTools(prompt: string): boolean {
  return TEST_REQUEST.test(prompt);
}

export interface TestToolPaths {
  /** Electron's executable, run as Node. */
  node: string;
  /** node_modules folder that holds @playwright/mcp and chrome-devtools-mcp (unpacked from the asar when packaged). */
  modules: string;
  /** Where Playwright MCP writes screenshots, traces and snapshots for this app session. */
  outDir: string;
  /** Installed Chrome or Edge; null = no browser, so no servers. */
  browser: { kind: 'chrome' | 'msedge'; path: string } | null;
}

const CHROME_PATHS = ['Google/Chrome/Application/chrome.exe'];
const EDGE_PATHS = ['Microsoft/Edge/Application/msedge.exe'];

/** First installed Chrome, else Edge (both drive the same way over CDP). Windows paths only; null elsewhere. */
export function findBrowser(env: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = existsSync): TestToolPaths['browser'] {
  const roots = [env['PROGRAMFILES'], env['PROGRAMFILES(X86)'], env['LOCALAPPDATA']].filter((r): r is string => !!r);
  for (const [kind, rels] of [['chrome', CHROME_PATHS], ['msedge', EDGE_PATHS]] as const) {
    for (const root of roots) for (const rel of rels) {
      const p = join(root, rel);
      if (exists(p)) return { kind, path: p };
    }
  }
  return null;
}

/** The two stdio server entries for --mcp-config, or null when no browser is installed or the packages are missing. */
export function testMcpServers(p: TestToolPaths, exists: (p: string) => boolean = existsSync): Record<string, unknown> | null {
  if (!p.browser) return null;
  const pwCli = join(p.modules, '@playwright', 'mcp', 'cli.js');
  const dtCli = join(p.modules, 'chrome-devtools-mcp', 'out', 'Default', 'gen', 'src', 'bin', 'chrome-devtools-mcp.js');
  const env = { ELECTRON_RUN_AS_NODE: '1', CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: '1' };
  const servers: Record<string, unknown> = {};
  if (exists(pwCli)) {
    servers[PLAYWRIGHT_SERVER] = {
      type: 'stdio',
      command: p.node,
      args: [pwCli, '--isolated', '--headless', '--browser', p.browser.kind, '--executable-path', p.browser.path, '--output-dir', p.outDir],
      env,
    };
  }
  if (exists(dtCli)) {
    servers[DEVTOOLS_SERVER] = {
      type: 'stdio',
      command: p.node,
      args: [dtCli, '--isolated', '--headless', '--executablePath', p.browser.path, '--usageStatistics=false', '--performanceCrux=false'],
      env,
    };
  }
  return Object.keys(servers).length ? servers : null;
}

/** Adds the test servers to an existing --mcp-config JSON (or makes one). Bad JSON in = only the test servers out. */
export function mergeMcpConfig(base: string | null, extra: Record<string, unknown>): string {
  let servers: Record<string, unknown> = {};
  if (base) {
    try {
      const parsed = JSON.parse(base) as { mcpServers?: Record<string, unknown> };
      if (parsed.mcpServers && typeof parsed.mcpServers === 'object') servers = parsed.mcpServers;
    } catch {
      /* ignored */
    }
  }
  return JSON.stringify({ mcpServers: { ...servers, ...extra } });
}

export const TEST_ARTIFACT_TTL_MS = 3 * 24 * 60 * 60 * 1000;
export const TEST_ARTIFACT_MAX_BYTES = 500 * 1024 * 1024;

async function sizeOf(p: string): Promise<number> {
  const s = await stat(p);
  if (!s.isDirectory()) return s.size;
  let total = 0;
  for (const n of await readdir(p)) total += await sizeOf(join(p, n)).catch(() => 0);
  return total;
}

/**
 * Storage cleanup for the test output folder (one sub-folder per app session): removes folders older than the TTL,
 * then the oldest ones until the rest fit under the size cap. `keep` (the current session's folder) is never removed.
 */
export async function cleanTestArtifacts(root: string, keep: string | null, now = Date.now(), ttl = TEST_ARTIFACT_TTL_MS, maxBytes = TEST_ARTIFACT_MAX_BYTES): Promise<number> {
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return 0;
  }
  const entries: { path: string; mtime: number; size: number }[] = [];
  for (const n of names) {
    const path = join(root, n);
    if (keep && path === keep) continue;
    try {
      const s = await stat(path);
      entries.push({ path, mtime: s.mtimeMs, size: await sizeOf(path) });
    } catch {
      /* skipped */
    }
  }
  entries.sort((a, b) => a.mtime - b.mtime);
  let total = entries.reduce((t, e) => t + e.size, 0);
  let removed = 0;
  for (const e of entries) {
    if (now - e.mtime <= ttl && total <= maxBytes) continue;
    try {
      await rm(e.path, { recursive: true, force: true });
      total -= e.size;
      removed += 1;
    } catch {
      /* skipped */
    }
  }
  return removed;
}
