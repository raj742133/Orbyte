import { existsSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeTempDir } from '../fixtures/temp-dirs';
import { lockDirFor, lockPath, readLedger, removeLockFile, sweepStaleLocks, writeLedger, writeLockFile, type LockData } from '../../src/main/ide-bridge/lock-file';

const data = (over: Partial<LockData> = {}): LockData => ({ workspaceFolders: ['C:\\w'], pid: process.pid, ideName: 'Orbyte', transport: 'ws', runningInWindows: true, authToken: 'a'.repeat(64), ...over });

describe('IDE lock file', () => {
  it('lives in CLAUDE_CONFIG_DIR/ide, else ~/.claude/ide', () => {
    expect(lockDirFor({ CLAUDE_CONFIG_DIR: join('X:', 'cfg') }, 'H')).toBe(join('X:', 'cfg', 'ide'));
    expect(lockDirFor({}, join('C:', 'home'))).toBe(join('C:', 'home', '.claude', 'ide'));
    expect(lockDirFor({ CLAUDE_CONFIG_DIR: '  ' }, 'H')).toBe(join('H', '.claude', 'ide'));
  });

  it('writes <port>.lock atomically with the fields the CLI reads, and leaves no temp file', async () => {
    const dir = join(makeTempDir(join(tmpdir(), 'orbyte-ide-lock-')), 'ide');
    const s = await writeLockFile(dir, 41234, data());
    expect(readdirSync(dir)).toEqual(['41234.lock']);
    expect(JSON.parse(readFileSync(lockPath(dir, 41234), 'utf8'))).toEqual(data());
    expect(s).toMatchObject({ port: 41234, pid: process.pid });
    // Rewrite (workspace folders changed) replaces the file in place.
    await writeLockFile(dir, 41234, data({ workspaceFolders: ['C:\\a', 'C:\\b'] }));
    expect(readdirSync(dir)).toEqual(['41234.lock']);
    expect(JSON.parse(readFileSync(lockPath(dir, 41234), 'utf8')).workspaceFolders).toEqual(['C:\\a', 'C:\\b']);
  });

  it('removes a lock only while it is still the file Orbyte wrote', async () => {
    const dir = makeTempDir(join(tmpdir(), 'orbyte-ide-lock-'));
    const s = await writeLockFile(dir, 5000, data());
    writeFileSync(lockPath(dir, 5000), '{"ideName":"Other"}'); // another IDE took the port
    expect(await removeLockFile(dir, s)).toBe(false);
    expect(existsSync(lockPath(dir, 5000))).toBe(true);
    const s2 = await writeLockFile(dir, 5001, data());
    expect(await removeLockFile(dir, s2)).toBe(true);
    expect(existsSync(lockPath(dir, 5001))).toBe(false);
  });

  it('startup sweep deletes only ledger-listed locks of dead Orbyte processes whose file is unchanged', async () => {
    const dir = makeTempDir(join(tmpdir(), 'orbyte-ide-lock-'));
    const ledger = join(makeTempDir(join(tmpdir(), 'orbyte-ide-ledger-')), 'ledger.json');
    const dead = await writeLockFile(dir, 6001, data({ pid: 999_991 }));
    const alive = await writeLockFile(dir, 6002, data({ pid: 999_992 }));
    const changed = await writeLockFile(dir, 6003, data({ pid: 999_993 }));
    writeFileSync(lockPath(dir, 6003), '{"x":1}');
    utimesSync(lockPath(dir, 6003), new Date(), new Date(Date.now() + 5000));
    writeFileSync(lockPath(dir, 7000), '{"ideName":"Visual Studio Code"}'); // never in the ledger: never touched
    await writeLedger(ledger, [dead, alive, changed]);

    const removed = await sweepStaleLocks(dir, ledger, (pid) => pid === 999_992);
    expect(removed).toBe(1);
    expect(existsSync(lockPath(dir, 6001))).toBe(false);
    expect(existsSync(lockPath(dir, 6002))).toBe(true);
    expect(existsSync(lockPath(dir, 6003))).toBe(true);
    expect(readFileSync(lockPath(dir, 7000), 'utf8')).toContain('Visual Studio Code');
    expect((await readLedger(ledger)).map((e) => e.port)).toEqual([6002]);
  });

  it('a corrupt ledger is treated as empty', async () => {
    const ledger = join(makeTempDir(join(tmpdir(), 'orbyte-ide-ledger-')), 'ledger.json');
    writeFileSync(ledger, '{not json');
    expect(await readLedger(ledger)).toEqual([]);
    writeFileSync(ledger, JSON.stringify([{ port: 'x' }]));
    expect(await readLedger(ledger)).toEqual([]);
  });
});
