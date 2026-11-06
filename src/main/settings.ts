// Settings service. Each key is stored as JSON and re-validated on read; bad stored values fall back to defaults.
import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_SETTINGS, Settings, SettingsPatch } from '../shared/schemas/app';
import { AppError } from './errors';

export interface SettingsService {
  get(): Settings;
  update(patch: SettingsPatch): Settings;
}

export function createSettingsService(db: DatabaseSync | null, now: () => number = Date.now): SettingsService {
  const shape = Settings.shape;

  function get(): Settings {
    const out: Record<string, unknown> = { ...DEFAULT_SETTINGS };
    if (!db) return Settings.parse(out);
    let rows: Array<{ key: string; value_json: string }>;
    try {
      rows = db.prepare('SELECT key, value_json FROM settings').all() as typeof rows;
    } catch {
      return Settings.parse(out); // e.g. safe mode after a failed first migration: no table yet
    }
    for (const { key, value_json } of rows) {
      if (!Object.hasOwn(shape, key)) continue;
      try {
        const parsed = shape[key as keyof typeof shape].safeParse(JSON.parse(value_json));
        if (parsed.success) out[key] = parsed.data;
      } catch {
        /* keep default */
      }
    }
    return Settings.parse(out);
  }

  function update(patch: SettingsPatch): Settings {
    const valid = SettingsPatch.parse(patch);
    if (!db) throw new AppError('SAFE_MODE', 'Settings cannot be saved in safe mode');
    const stmt = db.prepare(
      'INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at',
    );
    db.exec('BEGIN');
    try {
      for (const [key, value] of Object.entries(valid)) if (value !== undefined) stmt.run(key, JSON.stringify(value), now());
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* keep the original error */
      }
      throw err;
    }
    return get();
  }

  return { get, update };
}
