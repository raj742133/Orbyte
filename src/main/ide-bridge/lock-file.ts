// The lock file Claude Code reads to find an IDE: <CLAUDE_CONFIG_DIR or ~/.claude>/ide/<port>.lock (JSON).
// Orbyte only ever touches lock files it wrote itself. It keeps its own ledger (port, pid, mtime, size) in userData and
// never opens another IDE's lock file: stale-lock cleanup deletes a file only when the ledger says Orbyte wrote it,
// the writing process is gone, and the file's mtime and size still match what Orbyte wrote.
import { randomBytes } from 'node:crypto';
import { mkdirSync, unlinkSync } from 'node:fs';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { withLockRetry } from '../fs-retry';

export const IDE_NAME = 'Orbyte';

export interface LockData {
  workspaceFolders: string[];
  pid: number;
  ideName: string;
  transport: 'ws';
  runningInWindows: boolean;
  authToken: string;
}

export interface LockStamp {
  port: number;
  pid: number;
  mtimeMs: number;
  size: number;
}

const Ledger = z.array(z.object({ port: z.number().int().min(1).max(65535), pid: z.number().int().positive(), mtimeMs: z.number(), size: z.number().int().nonnegative() }).strict()).max(64);

/** Where the CLI looks: CLAUDE_CONFIG_DIR when set, else ~/.claude; then /ide. */
export function lockDirFor(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const base = env['CLAUDE_CONFIG_DIR']?.trim() || join(home, '.claude');
  return join(base, 'ide');
}

export const lockPath = (dir: string, port: number): string => join(dir, `${port}.lock`);

/** Atomic write: a temp file in the same folder (not *.lock, so the CLI never reads it half-written), then rename. */
export async function writeLockFile(dir: string, port: number, data: LockData): Promise<LockStamp> {
  await mkdir(dir, { recursive: true });
  const file = lockPath(dir, port);
  const tmp = join(dir, `.${port}.${randomBytes(6).toString('hex')}.tmp`);
  await writeFile(tmp, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 });
  try {
    await withLockRetry('ide lock', () => rename(tmp, file), () => undefined);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
  const st = await stat(file);
  return { port, pid: data.pid, mtimeMs: st.mtimeMs, size: st.size };
}

const matches = async (file: string, s: LockStamp) => {
  try {
    const st = await stat(file);
    return st.mtimeMs === s.mtimeMs && st.size === s.size;
  } catch {
    return false;
  }
};

/** Removes our lock file, but only if it is still the one we wrote (another IDE may have taken the port since). */
export async function removeLockFile(dir: string, s: LockStamp): Promise<boolean> {
  const file = lockPath(dir, s.port);
  if (!(await matches(file, s))) return false;
  try {
    await unlink(file);
    return true;
  } catch {
    return false;
  }
}

/** For process 'exit': synchronous, best effort, no stat (the file was ours a moment ago). */
export function removeLockFileSync(dir: string, port: number): void {
  try {
    unlinkSync(lockPath(dir, port));
  } catch {
    /* already gone */
  }
}

export async function readLedger(file: string): Promise<LockStamp[]> {
  try {
    const parsed = Ledger.safeParse(JSON.parse(await readFile(file, 'utf8')));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

export async function writeLedger(file: string, entries: LockStamp[]): Promise<void> {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify(entries.slice(-64)), 'utf8');
  await withLockRetry('ide ledger', () => rename(tmp, file), () => undefined);
}

export const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/**
 * Startup cleanup: lock files from earlier Orbyte runs that did not exit cleanly. Only ledger entries whose process is
 * gone are considered, and only files whose mtime and size still match are deleted. Returns how many were removed.
 */
export async function sweepStaleLocks(dir: string, ledgerFile: string, alive: (pid: number) => boolean = pidAlive): Promise<number> {
  const entries = await readLedger(ledgerFile);
  const keep: LockStamp[] = [];
  let removed = 0;
  for (const e of entries) {
    if (e.pid === process.pid || alive(e.pid)) {
      keep.push(e);
      continue;
    }
    if (await removeLockFile(dir, e)) removed++;
  }
  if (keep.length !== entries.length) await writeLedger(ledgerFile, keep);
  return removed;
}
