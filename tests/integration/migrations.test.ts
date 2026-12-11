// TESTING.md #7: migrations against real node:sqlite in temp dirs.
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { MAX_BACKUPS, openDatabase, type OpenResult } from '../../src/main/persistence/db';
import { MIGRATIONS, type Migration } from '../../src/main/persistence/migrations';
import { makeTempDir } from '../fixtures/temp-dirs';

const opened: Array<DatabaseSync | null> = [];
function open(dir: string, migrations?: readonly Migration[], backupsDir = join(dir, 'backups'), now?: () => number): OpenResult {
  const r = openDatabase({ file: join(dir, 'orbyte.sqlite'), backupsDir, migrations, now });
  opened.push(r.db);
  return r;
}
function close(r: OpenResult) {
  r.db?.close();
}
afterEach(() => {
  for (const db of opened.splice(0)) {
    try {
      db?.close();
    } catch {
      /* already closed */
    }
  }
});
const tmp = () => makeTempDir(join(tmpdir(), 'orbyte-db-'));
const tables = (db: DatabaseSync) =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);

const LATEST = MIGRATIONS.at(-1)!.version;
const V2_OK: Migration = { version: LATEST + 1, name: 'add_notes', sql: 'CREATE TABLE notes (id INTEGER PRIMARY KEY) STRICT;' };
const V2_BAD: Migration = { version: LATEST + 1, name: 'broken', sql: 'CREATE TABLE half_done (id INTEGER) STRICT; THIS IS NOT SQL;' };

describe('openDatabase', () => {
  it('fresh DB applies all migrations without a backup', () => {
    const r = open(tmp());
    expect(r).toMatchObject({ safeMode: false, version: MIGRATIONS.at(-1)!.version, backupPath: null });
    expect(tables(r.db!)).toEqual(expect.arrayContaining(['schema_migrations', 'settings', 'secret_refs']));
  });

  it('re-running is idempotent and takes no backup', () => {
    const dir = tmp();
    close(open(dir));
    const r = open(dir);
    expect(r).toMatchObject({ safeMode: false, version: LATEST, backupPath: null });
    expect((r.db!.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as { n: number }).n).toBe(MIGRATIONS.length);
  });

  it('backs up before a pending migration on an existing DB', () => {
    const dir = tmp();
    close(open(dir));
    const r = open(dir, [...MIGRATIONS, V2_OK]);
    expect(r.safeMode).toBe(false);
    expect(r.version).toBe(LATEST + 1);
    expect(r.backupPath).not.toBeNull();
    expect(existsSync(r.backupPath!)).toBe(true);
    expect(r.backupPath).toMatch(new RegExp(`\\.v${LATEST}\\.bak$`));
  });

  it('a failing migration rolls back, keeps the backup, and enters read-only safe mode', () => {
    const dir = tmp();
    const first = open(dir);
    first.db!.prepare("INSERT INTO settings VALUES ('theme', '\"dark\"', 1)").run();
    close(first);

    const r = open(dir, [...MIGRATIONS, V2_BAD]);
    expect(r.safeMode).toBe(true);
    expect(r.version).toBe(LATEST);
    expect(r.safeModeReason).toMatch(new RegExp(`Migration ${LATEST + 1} \\(broken\\) failed`));
    expect(r.backupPath && existsSync(r.backupPath)).toBe(true);
    expect(tables(r.db!)).not.toContain('half_done');
    // Existing data survives and the handle refuses writes.
    expect(r.db!.prepare("SELECT value_json FROM settings WHERE key='theme'").get()).toEqual({ value_json: '"dark"' });
    expect(() => r.db!.prepare("INSERT INTO settings VALUES ('x', '1', 1)").run()).toThrow(/readonly/i);
  });

  it('a corrupt file enters safe mode with no DB handle and is left untouched', () => {
    const dir = tmp();
    const file = join(dir, 'orbyte.sqlite');
    writeFileSync(file, 'this is definitely not an sqlite database '.repeat(200));
    const r = open(dir);
    expect(r).toMatchObject({ db: null, safeMode: true, version: 0 });
    expect(r.safeModeReason).toMatch(/could not be opened/);
    expect(readdirSync(dir)).toEqual(['orbyte.sqlite']);
  });

  it('a schema newer than the app enters read-only safe mode without migrating', () => {
    const dir = tmp();
    close(open(dir, [...MIGRATIONS, V2_OK]));
    const r = open(dir); // this build only knows v1
    expect(r.safeMode).toBe(true);
    expect(r.version).toBe(LATEST + 1);
    expect(r.safeModeReason).toMatch(/newer than this app supports/);
    expect(r.backupPath).toBeNull();
  });

  it('if the backup cannot be written, no migration runs', () => {
    const dir = tmp();
    close(open(dir));
    const notADir = join(dir, 'backups-is-a-file');
    writeFileSync(notADir, 'x');
    const r = open(dir, [...MIGRATIONS, V2_OK], notADir);
    expect(r.safeMode).toBe(true);
    expect(r.version).toBe(LATEST);
    expect(r.safeModeReason).toMatch(/Backup before migration failed/);
    expect(tables(r.db!)).not.toContain('notes');
  });

  it(`keeps at most ${MAX_BACKUPS} backups`, () => {
    const dir = tmp();
    close(open(dir));
    for (let v = 2; v <= MAX_BACKUPS + 3; v++) {
      const ms = Array.from({ length: v - 1 }, (_, i) => ({ version: LATEST + i + 1, name: `m${i + 1}`, sql: `CREATE TABLE t${i + 1} (id INTEGER) STRICT;` }));
      close(open(dir, [...MIGRATIONS, ...ms], undefined, () => 1_000 + v));
    }
    expect(readdirSync(join(dir, 'backups')).filter((f) => f.endsWith('.bak'))).toHaveLength(MAX_BACKUPS);
  });
});
