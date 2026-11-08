// Ordered schema migrations. Append only; never edit a shipped migration.
export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'settings_and_secret_refs',
    sql: `
      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE secret_refs (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        ciphertext_b64 TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
    `,
  },
  {
    version: 2,
    name: 'providers',
    sql: `
      CREATE TABLE providers (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        kind TEXT NOT NULL,
        target TEXT NOT NULL,
        secret_ref_id TEXT,
        billing TEXT NOT NULL,
        privacy TEXT NOT NULL,
        latency_ms INTEGER,
        enabled INTEGER NOT NULL,
        capabilities_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
    `,
  },
];
