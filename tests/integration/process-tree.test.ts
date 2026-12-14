// SECURITY R5, R6, P2-6: tree kill leaves no survivors, including a grandchild whose parent died first.
import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { descendants, isAlive, killTree, processRows, processTable, run, which } from '../../src/main/process';

const NODE = process.execPath;
// Child spawns a grandchild, prints both PIDs, then both sleep.
// detached=1 puts the grandchild outside the child's libuv job object, like a daemon that outlives its parent.
const TREE = `
const { spawn } = require('node:child_process');
const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: process.argv[1] === '1' });
console.log(process.pid + ' ' + g.pid);
setInterval(() => {}, 1000);
`;

function spawnTree(detached = false): Promise<{ child: number; grandchild: number }> {
  return new Promise((resolve, reject) => {
    const c = spawn(NODE, ['-e', TREE, detached ? '1' : '0'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    c.stdout.once('data', (d: Buffer) => {
      const [a, b] = d.toString().trim().split(' ').map(Number);
      resolve({ child: a!, grandchild: b! });
    });
    c.once('error', reject);
  });
}

/** The process table can lag the PID the child just printed, most of all while the full suite loads the machine. Poll instead of reading it once. */
async function descendantsOf(pid: number, want: number): Promise<number[]> {
  const until = Date.now() + 10_000;
  for (;;) {
    const d = descendants(pid, await processTable());
    if (d.includes(want) || Date.now() > until) return d;
    await new Promise((res) => setTimeout(res, 100));
  }
}

describe.runIf(process.platform === 'win32')('killTree', () => {
  it('finds descendants in the process table', async () => {
    const { child, grandchild } = await spawnTree();
    try {
      expect(await descendantsOf(child, grandchild)).toContain(grandchild);
    } finally {
      await killTree(child);
    }
  }, 20_000);

  it('kills child and grandchild and verifies none survive', async () => {
    const { child, grandchild } = await spawnTree();
    expect(isAlive(child) && isAlive(grandchild)).toBe(true);
    expect(await killTree(child)).toEqual([]);
    expect(isAlive(child) || isAlive(grandchild)).toBe(false);
  }, 20_000);

  it('kills a detached tree via taskkill /T while the parent lives', async () => {
    const { child, grandchild } = await spawnTree(true);
    expect(await killTree(child)).toEqual([]);
    expect(isAlive(grandchild)).toBe(false);
  }, 20_000);

  it('kills an orphaned grandchild from the snapshot after its parent died', async () => {
    const { child, grandchild } = await spawnTree(true);
    const snapshot = await descendantsOf(child, grandchild);
    process.kill(child, 'SIGKILL'); // the grandchild is now re-parented; taskkill /T cannot reach it
    await new Promise((r) => setTimeout(r, 200));
    expect(isAlive(grandchild)).toBe(true);
    expect(await killTree(child, snapshot)).toEqual([]);
    expect(isAlive(grandchild)).toBe(false);
  }, 20_000);

  // Checks the assumption the post-kill sweep relies on: Windows keeps a dead parent's PID as ParentProcessId.
  // (The sweep itself targets processes started during the kill window; that race is not tested deterministically.)
  it('finds and kills a detached orphan with no snapshot, via its stale ParentProcessId', async () => {
    const { child, grandchild } = await spawnTree(true);
    process.kill(child, 'SIGKILL'); // the grandchild was never snapshotted
    await new Promise((r) => setTimeout(r, 200));
    expect(isAlive(grandchild)).toBe(true);
    expect(await killTree(child)).toEqual([]);
    expect(isAlive(grandchild)).toBe(false);
  }, 20_000);
});

// The race the sweep exists for: a process that keeps starting detached children while it is being killed.
// Children are spawned every few ms (capped, so a failure cannot run away) and each pid is printed as it starts;
// every pid the test saw must be gone once killTree returns, however many were started inside the kill window.
describe.runIf(process.platform === 'win32')('killTree against a process that keeps spawning', () => {
  const SPAWNER = `
const { spawn } = require('node:child_process');
let n = 0;
const t = setInterval(() => {
  if (++n > 300) return clearInterval(t);
  const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', detached: true });
  console.log(g.pid);
}, 5);
`;
  it.each([1, 2, 3])('leaves none of the children it started behind (run %i)', async () => {
    const seen = new Set<number>();
    const c = spawn(NODE, ['-e', SPAWNER], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let buf = '';
    c.stdout.on('data', (d: Buffer) => {
      buf += d.toString();
      const lines = buf.split(String.fromCharCode(10));
      buf = lines.pop() ?? '';
      for (const l of lines) if (/^\d+$/.test(l)) seen.add(Number(l));
    });
    const end = Date.now() + 10_000;
    while (seen.size < 8 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    expect(seen.size).toBeGreaterThanOrEqual(8);
    const killAt = (Date.now() + 11_644_473_600_000) * 10_000; // Windows file time, for telling reused pids apart
    const survivors = await killTree(c.pid!); // no snapshot of the children is passed: it must find them itself
    await new Promise((r) => setTimeout(r, 300)); // output still in the pipe when the spawner died
    // A pid seen earlier can already belong to another process (pids are reused fast under load): only a process that
    // started before the kill finished is a leftover of this spawner.
    const rows = await processRows();
    const leftover = [...seen].filter((p) => isAlive(p) && (rows.get(p)?.created ?? 0) <= killAt);
    for (const p of leftover) {
      try {
        process.kill(p, 'SIGKILL'); // never leak from a failing test
      } catch {
        /* gone or not ours */
      }
    }
    expect(survivors).toEqual([]);
    expect(leftover).toEqual([]);
  }, 30_000);
});

describe('run', () => {
  it('passes shell metacharacters as literal argv, never to a shell (R5)', async () => {
    for (const evil of ['a & echo pwned', 'a; echo pwned', 'a | echo pwned', '$(echo pwned)', '`echo pwned`', '"a" && calc']) {
      const r = await run(NODE, ['-e', 'console.log(JSON.stringify(process.argv[1]))', evil]);
      expect(JSON.parse(r.stdout)).toBe(evil);
    }
  });
  it('refuses relative executables and reports timeouts', async () => {
    await expect(run('node', ['-v'])).rejects.toThrow(/absolute/);
    const r = await run(NODE, ['-e', 'setTimeout(() => {}, 10000)'], { timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
  });
  it('which resolves to an absolute path and ignores relative PATH entries', () => {
    expect(which('node')).toMatch(/node(\.exe)?$/i);
    expect(which('node', '.;bin')).toBeNull();
  });
});
