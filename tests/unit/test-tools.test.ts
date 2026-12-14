// Playwright / Chrome DevTools MCP wiring (src/main/agent/test-tools.ts) and the test-output cleanup.
import { mkdirSync, readFileSync, utimesSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cleanTestArtifacts, findBrowser, listTestShots, mergeMcpConfig, testArtifactDir, testMcpServers, TEST_TOOL_RULES, wantsTestTools } from '../../src/main/agent/test-tools';
import { createClaudeCodeClient } from '../../src/main/providers/claude-code';
import { ClaudeCodeTarget } from '../../src/shared/schemas/providers';
import { makeTempDir } from '../fixtures/temp-dirs';

describe('wantsTestTools', () => {
  it('turns on for testing and browser-debugging requests', () => {
    for (const p of ['test the login page', 'run the e2e tests', 'Use Playwright to check it', 'open devtools and look', 'any console errors?', 'debug the layout', 'smoke-test the app', 'repro the bug'])
      expect(wantsTestTools(p), p).toBe(true);
  });
  it('stays off for ordinary requests', () => {
    for (const p of ['rename this function', 'what is the latest version', 'explain contest rules', 'draw a diagram'])
      expect(wantsTestTools(p), p).toBe(false);
  });
});

describe('findBrowser', () => {
  const env = { PROGRAMFILES: 'C:/PF', 'PROGRAMFILES(X86)': 'C:/PF86', LOCALAPPDATA: 'C:/L' };
  it('prefers Chrome, then Edge, else null', () => {
    expect(findBrowser(env, (p) => p.includes('chrome.exe') || p.includes('msedge.exe'))?.kind).toBe('chrome');
    expect(findBrowser(env, (p) => p.includes('msedge.exe'))?.kind).toBe('msedge');
    expect(findBrowser(env, () => false)).toBeNull();
  });
});

describe('testMcpServers', () => {
  const paths = { node: 'C:/e/electron.exe', modules: 'C:/app/node_modules', outDir: 'C:/u/test-artifacts/s1', browser: { kind: 'chrome' as const, path: 'C:/PF/chrome.exe' } };
  it('runs both servers under Electron-as-Node, isolated and headless, with the installed browser', () => {
    const s = testMcpServers(paths, () => true) as Record<string, { command: string; args: string[]; env: Record<string, string> }>;
    expect(Object.keys(s)).toEqual(['playwright', 'chrome-devtools']);
    for (const v of Object.values(s)) {
      expect(v.command).toBe(paths.node);
      expect(v.env['ELECTRON_RUN_AS_NODE']).toBe('1');
      expect(v.args).toContain('--isolated');
      expect(v.args).toContain('--headless');
      expect(v.args).toContain('C:/PF/chrome.exe');
    }
    expect(s['playwright']!.args).toContain(paths.outDir);
    expect(s['chrome-devtools']!.args).toContain('--usageStatistics=false');
  });
  it('gives nothing without a browser or packages', () => {
    expect(testMcpServers({ ...paths, browser: null }, () => true)).toBeNull();
    expect(testMcpServers(paths, () => false)).toBeNull();
  });
  it('mergeMcpConfig keeps the existing servers', () => {
    const merged = JSON.parse(mergeMcpConfig(JSON.stringify({ mcpServers: { a: { type: 'http' } } }), { b: { type: 'stdio' } }));
    expect(Object.keys(merged.mcpServers)).toEqual(['a', 'b']);
    expect(Object.keys(JSON.parse(mergeMcpConfig('not json', { b: 1 })).mcpServers)).toEqual(['b']);
  });
});

describe('Claude Code run attaches the test servers only for testing turns', () => {
  const FAKE = `const fs=require('node:fs');let i='';process.stdin.on('data',d=>i+=d);process.stdin.on('end',()=>{fs.appendFileSync(process.env.FAKE_LOG,JSON.stringify(process.argv.slice(2))+'\\n');process.stdout.write(JSON.stringify({type:'result',subtype:'success',is_error:false,session_id:'s',result:'{"type":"final","message":"ok"}'})+'\\n');});`;
  it('adds the servers and their allow rules when asked to test, not otherwise', async () => {
    const dir = makeTempDir(join(tmpdir(), 'orbyte-tt-'));
    const script = join(dir, 'fake.js');
    const log = join(dir, 'log');
    writeFileSync(script, FAKE);
    writeFileSync(log, '');
    const MCP = JSON.stringify({ mcpServers: { 'orbyte-preview': { type: 'http', url: 'http://127.0.0.1:1/mcp' } } });
    const c = createClaudeCodeClient({
      target: ClaudeCodeTarget.parse({ command: 'claude', loginTermsAcknowledged: true }),
      resolve: () => ({ file: process.execPath, prefixArgs: [script] }),
      baseEnv: { ...process.env, FAKE_LOG: log },
      passEnv: [/^FAKE_/],
      mcpConfig: async () => MCP,
      testTools: () => ({ playwright: { type: 'stdio', command: 'x', args: [] } }),
    });
    await c.next({ taskId: 'a', prompt: 'test the signup form in the browser', history: [], signal: new AbortController().signal });
    await c.next({ taskId: 'b', prompt: 'rename foo to bar', history: [], signal: new AbortController().signal });
    const [withTests, without] = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]);
    const cfg = (a: string[]) => JSON.parse(a[a.indexOf('--mcp-config') + 1]!).mcpServers;
    const allowed = (a: string[]) => a[a.indexOf('--allowedTools') + 1]!;
    expect(Object.keys(cfg(withTests!))).toEqual(['orbyte-preview', 'playwright']);
    for (const r of TEST_TOOL_RULES) expect(allowed(withTests!)).toContain(r);
    expect(Object.keys(cfg(without!))).toEqual(['orbyte-preview']);
    expect(allowed(without!)).not.toContain('mcp__playwright');
    // A chat turn that tests runs in default mode (plan mode refuses navigate/click) with only the read built-ins.
    expect(withTests![withTests!.indexOf('--permission-mode') + 1]).toBe('default');
    expect(withTests![withTests!.indexOf('--tools') + 1]).toBe('Read,Glob,Grep');
    expect(without![without!.indexOf('--permission-mode') + 1]).toBe('plan');
  });
});

describe('cleanTestArtifacts', () => {
  it('removes old session folders and the oldest ones over the size cap, never the current one', async () => {
    const root = makeTempDir(join(tmpdir(), 'orbyte-ta-'));
    const now = Date.now();
    const mk = (name: string, ageMs: number, bytes: number) => {
      const d = join(root, name);
      mkdirSync(d);
      writeFileSync(join(d, 'shot.png'), Buffer.alloc(bytes));
      const t = (now - ageMs) / 1000;
      utimesSync(d, t, t);
      return d;
    };
    mk('old', 5 * 86400000, 10);
    mk('mid', 3600000, 600);
    mk('new', 60000, 600);
    const keep = mk('current', 10 * 86400000, 10);
    const removed = await cleanTestArtifacts(root, keep, now, 3 * 86400000, 1000);
    expect(removed).toBe(2);
    expect(readdirSync(root).sort()).toEqual(['current', 'new']);
    expect(existsSync(keep)).toBe(true);
    expect(await cleanTestArtifacts(join(root, 'missing'), null)).toBe(0);
  });
});

describe('test screenshots for Proof', () => {
  it('names folders per project and task, lists only real images of that project, newest first', async () => {
    const root = makeTempDir(join(tmpdir(), 'orbyte-ts-'));
    expect(testArtifactDir(root, 'p1', 'task/1')).toBe(join(root, 'p1__task_1'));
    const png = Buffer.from('89504e470d0a1a0a0000', 'hex');
    const a = testArtifactDir(root, 'p1', 't1');
    const b = testArtifactDir(root, 'p2', 't2');
    mkdirSync(a);
    mkdirSync(b);
    writeFileSync(join(a, 'old.png'), png);
    utimesSync(join(a, 'old.png'), 1000, 1000);
    writeFileSync(join(a, 'new.png'), png);
    writeFileSync(join(a, 'fake.png'), 'not an image');
    writeFileSync(join(b, 'other.png'), png);
    const shots = await listTestShots(root, 'p1');
    expect(shots.map((s) => s.name)).toEqual(['new.png', 'old.png']);
    expect(shots[0]!.dataUrl.startsWith('data:image/png;base64,')).toBe(true);
    expect(await listTestShots(join(root, 'none'), 'p1')).toEqual([]);
  });
});
