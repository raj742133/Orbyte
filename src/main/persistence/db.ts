// node:sqlite wrapper: integrity check, backup, transactional migrations, read-only safe mode (ARCHITECTURE §5).
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS, type Migration } from './migrations';

export const MAX_BACKUPS = 5;

export interface OpenResult {
  /** Null only when the file could not be opened at all. */
  db: DatabaseSync | null;
  safeMode: boolean;
  safeModeReason: string | null;
  backupPath: string | null;
  version: number;
}

export interface OpenOptions {
  file: string;
  backupsDir: string;
  migrations?: readonly Migration[];
  now?: () => number;
}

function currentVersion(db: DatabaseSync): number {
  const row = db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get() as { v: number };
  return Number(row.v);
}

function integrityOk(db: DatabaseSync): boolean {
  const row = db.prepare('PRAGMA quick_check').get() as Record<string, unknown> | undefined;
  return row !== undefined && Object.values(row)[0] === 'ok';
}

/** Copy the DB (after a WAL checkpoint) into backupsDir and keep only the newest MAX_BACKUPS. */
export function backupDatabase(db: DatabaseSync, file: string, backupsDir: string, stamp: number, version: number): string {
  mkdirSync(backupsDir, { recursive: true });
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const target = join(backupsDir, `${basename(file)}.${stamp}.v${version}.bak`);
  copyFileSync(file, target);
  const prefix = `${basename(file)}.`;
  const backups = readdirSync(backupsDir)
    .filter((f) => f.startsWith(prefix) && f.endsWith('.bak'))
    .map((f) => ({ f, t: statSync(join(backupsDir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t || b.f.localeCompare(a.f));
  for (const { f } of backups.slice(MAX_BACKUPS)) rmSync(join(backupsDir, f), { force: true });
  return target;
}

/**
 * Remove one secret row from every backup copy, zero the freed pages and compact the file, so a deleted secret's
 * ciphertext does not survive in `backups/`. A backup that predates the table, or cannot be opened, is skipped
 * (it holds no row to scrub). Returns how many backups were rewritten.
 */
export function scrubBackups(backupsDir: string, secretId: string): number {
  if (!existsSync(backupsDir)) return 0;
  let n = 0;
  for (const f of readdirSync(backupsDir).filter((x) => x.endsWith('.bak'))) {
    const path = join(backupsDir, f);
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(path);
      db.exec('PRAGMA secure_delete = ON');
      const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'secret_refs'").get();
      if (!has) continue;
      db.prepare('DELETE FROM secret_refs WHERE id = ?').run(secretId);
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      db.exec('VACUUM');
      n++;
    } catch {
      /* unreadable backup: leave it alone */
    } finally {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
      // A backup opened read-write may leave empty -wal/-shm files behind.
      for (const s of ['-wal', '-shm']) rmSync(path + s, { force: true });
    }
  }
  return n;
}

function openReadOnly(file: string): DatabaseSync | null {
  try {
    return new DatabaseSync(file, { readOnly: true });
  } catch {
    return null;
  }
}

export function openDatabase(opts: OpenOptions): OpenResult {
  const migrations = [...(opts.migrations ?? MIGRATIONS)].sort((a, b) => a.version - b.version);
  const now = opts.now ?? Date.now;
  const existed = existsSync(opts.file) && statSync(opts.file).size > 0;

  let db: DatabaseSync | undefined;
  try {
    // Health check read-only first, so a damaged file is never written to (no WAL recovery, no journal) before safe mode.
    let checked = false;
    if (existed) {
      const ro = openReadOnly(opts.file);
      if (ro) {
        checked = true;
        let ok = false;
        try {
          ok = integrityOk(ro);
        } finally {
          ro.close();
        }
        if (!ok) throw new Error('integrity check failed');
      }
    }
    db = new DatabaseSync(opts.file);
    if (existed && !checked && !integrityOk(db)) throw new Error('integrity check failed'); // RO open unavailable (e.g. no -shm); recheck
    // secure_delete: freed pages (e.g. a deleted secret's ciphertext) are zeroed instead of left in the free list.
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 2000; PRAGMA secure_delete = ON;');
    db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)');
  } catch (err) {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
    return {
      db: null,
      safeMode: true,
      safeModeReason: `Database could not be opened (${err instanceof Error ? err.message : 'unknown error'}). The file was left untouched: ${opts.file}`,
      backupPath: null,
      version: 0,
    };
  }

  const from = currentVersion(db);
  const known = migrations.at(-1)?.version ?? 0;
  if (from > known) {
    // Written by a newer Orbyte build: never write to a schema we do not understand.
    db.close();
    return {
      db: openReadOnly(opts.file),
      safeMode: true,
      safeModeReason: `Database schema v${from} is newer than this app supports (v${known}).`,
      backupPath: null,
      version: from,
    };
  }
  const pending = migrations.filter((m) => m.version > from);
  let backupPath: string | null = null;
  if (pending.length > 0 && existed) {
    try {
      backupPath = backupDatabase(db, opts.file, opts.backupsDir, now(), from);
    } catch (err) {
      db.close();
      return {
        db: openReadOnly(opts.file),
        safeMode: true,
        safeModeReason: `Backup before migration failed (${err instanceof Error ? err.message : 'unknown error'}); no migration was run.`,
        backupPath: null,
        version: from,
      };
    }
  }

  let version = from;
  for (const m of pending) {
    try {
      db.exec('BEGIN IMMEDIATE');
      db.exec(m.sql);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(m.version, m.name, now());
      db.exec('COMMIT');
      version = m.version;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* already rolled back */
      }
      db.close();
      return {
        db: openReadOnly(opts.file),
        safeMode: true,
        safeModeReason: `Migration ${m.version} (${m.name}) failed: ${err instanceof Error ? err.message : 'unknown error'}.${backupPath ? ` Backup: ${backupPath}` : ''}`,
        backupPath,
        version,
      };
    }
  }
  return { db, safeMode: false, safeModeReason: null, backupPath, version };
}
