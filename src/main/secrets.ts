// Secrets service (ARCHITECTURE §6). Only ciphertext + an opaque ref is persisted; no plaintext fallback.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { SecretRef, SecretStoreRequest } from '../shared/schemas/app';
import { AppError } from './errors';
import type { Redactor } from './redact';

/** The async safeStorage surface we depend on (verified on Electron 45.1.0, see FEASIBILITY). */
export interface Encryptor {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(plain: string): Promise<Buffer>;
  decryptStringAsync(cipher: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
}

/**
 * Asks the user, in a main-process dialog the renderer cannot draw or click, before a secret is saved or deleted.
 * The renderer may request either action; only the user can approve it.
 */
export type ConfirmSecretAction = (action: 'store' | 'delete', label: string) => Promise<boolean>;

export interface SecretsService {
  status(): Promise<{ available: boolean }>;
  list(): SecretRef[];
  store(req: SecretStoreRequest): Promise<SecretRef>;
  remove(id: string): Promise<{ deleted: boolean }>;
  /** Main-process only. Never exposed over IPC. */
  reveal(id: string): Promise<string>;
  /** Startup: decrypt every stored secret once so the redactor knows it before any output is produced. */
  registerAll(): Promise<number>;
}

type Row = { id: string; label: string; provider_id: string; ciphertext_b64: string; created_at: number };
const toRef = (r: Row): SecretRef => ({ id: r.id, label: r.label, providerId: r.provider_id, createdAt: Number(r.created_at) });

export function createSecretsService(
  db: DatabaseSync | null,
  enc: Encryptor,
  redactor: Redactor,
  confirm: ConfirmSecretAction,
  now: () => number = Date.now,
  /** Removes the deleted secret from backup copies of the database (db.ts scrubBackups). */
  scrubBackups: (id: string) => void = () => undefined,
): SecretsService {
  const declined = () => new AppError('PERMISSION_DENIED', 'The secret change was not approved');
  async function available(): Promise<boolean> {
    try {
      return (await enc.isAsyncEncryptionAvailable()) === true;
    } catch {
      return false;
    }
  }

  return {
    async status() {
      return { available: await available() };
    },
    list() {
      if (!db) return [];
      try {
        const rows = db.prepare('SELECT id, label, provider_id, created_at FROM secret_refs ORDER BY created_at').all() as Row[];
        return rows.map(toRef);
      } catch {
        return []; // safe mode with no table yet
      }
    },
    async store(req) {
      if (!db) throw new AppError('SAFE_MODE', 'Secrets cannot be saved in safe mode');
      if (!(await available())) {
        throw new AppError('SECRETS_UNAVAILABLE', 'OS encryption is unavailable, so Orbyte will not store this secret');
      }
      redactor.register(req.value); // before the dialog: the value is already in main memory either way
      if (!(await confirm('store', req.label))) throw declined();
      const cipher = await enc.encryptStringAsync(req.value);
      const row: Row = { id: randomUUID(), label: req.label, provider_id: req.providerId, ciphertext_b64: cipher.toString('base64'), created_at: now() };
      db.prepare('INSERT INTO secret_refs (id, label, provider_id, ciphertext_b64, created_at) VALUES (?, ?, ?, ?, ?)').run(
        row.id,
        row.label,
        row.provider_id,
        row.ciphertext_b64,
        row.created_at,
      );
      return toRef(row);
    },
    async remove(id) {
      if (!db) throw new AppError('SAFE_MODE', 'Secrets cannot be deleted in safe mode');
      const row = db.prepare('SELECT label FROM secret_refs WHERE id = ?').get(id) as { label: string } | undefined;
      if (!row) return { deleted: false };
      if (!(await confirm('delete', row.label))) throw declined();
      const res = db.prepare('DELETE FROM secret_refs WHERE id = ?').run(id);
      // secure_delete (db.ts) zeroes the freed page; the checkpoint moves that into the main file and empties the WAL.
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      try {
        scrubBackups(id);
      } catch {
        /* the live row is already gone; a backup that cannot be scrubbed is disclosed, not fatal */
      }
      return { deleted: Number(res.changes) > 0 };
    },
    async registerAll() {
      if (!db || !(await available())) return 0;
      let rows: Pick<Row, 'ciphertext_b64'>[];
      try {
        rows = db.prepare('SELECT ciphertext_b64 FROM secret_refs').all() as Pick<Row, 'ciphertext_b64'>[];
      } catch {
        return 0; // safe mode with no table yet
      }
      let n = 0;
      for (const r of rows) {
        try {
          redactor.register((await enc.decryptStringAsync(Buffer.from(r.ciphertext_b64, 'base64'))).result);
          n++;
        } catch {
          /* undecryptable (other user/machine): it cannot be revealed either, so nothing to redact */
        }
      }
      return n;
    },
    async reveal(id) {
      const row = db?.prepare('SELECT * FROM secret_refs WHERE id = ?').get(id) as Row | undefined;
      if (!row) throw new AppError('NOT_FOUND', 'Secret not found');
      const { result } = await enc.decryptStringAsync(Buffer.from(row.ciphertext_b64, 'base64'));
      redactor.register(result);
      return result;
    },
  };
}
