// Settings > Storage: sizes of fixed userData areas; Clean up empties only the safe ones.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createStorage } from '../../src/main/storage';
import { formatBytes } from '../../src/shared/format-bytes';
import { makeTempDir } from '../fixtures/temp-dirs';

describe('storage', () => {
  it('measures areas and cleans only the cleanable ones', async () => {
    const ud = makeTempDir(join(tmpdir(), 'orbyte-st-'));
    for (const d of ['test-artifacts/p__t', 'updates', 'backups']) mkdirSync(join(ud, d), { recursive: true });
    writeFileSync(join(ud, 'test-artifacts/p__t/a.png'), Buffer.alloc(1000));
    writeFileSync(join(ud, 'updates/setup.exe'), Buffer.alloc(500));
    writeFileSync(join(ud, 'backups/b.sqlite'), Buffer.alloc(300));
    writeFileSync(join(ud, 'orbyte.sqlite'), Buffer.alloc(200));
    const clear = vi.fn(async () => undefined);
    const purge = vi.fn(async () => 0);
    const s = createStorage({ userData: ud, browserCache: { size: async () => 50, clear }, purgeAttachments: purge });
    const byId = Object.fromEntries((await s.usage()).map((a) => [a.id, a]));
    expect(byId['testArtifacts']!.bytes).toBe(1000);
    expect(byId['updates']!.bytes).toBe(500);
    expect(byId['database']).toMatchObject({ bytes: 200, cleanable: false });
    expect(byId['backups']).toMatchObject({ bytes: 300, cleanable: false });
    const r = await s.clean(['testArtifacts', 'updates', 'browserCache', 'attachments']);
    expect(r.freed).toBe(1500);
    expect(existsSync(join(ud, 'test-artifacts'))).toBe(true);
    expect(existsSync(join(ud, 'test-artifacts/p__t'))).toBe(false);
    expect(existsSync(join(ud, 'backups/b.sqlite'))).toBe(true);
    expect(existsSync(join(ud, 'orbyte.sqlite'))).toBe(true);
    expect(clear).toHaveBeenCalledOnce();
    expect(purge).toHaveBeenCalledOnce();
  });
  it('formats sizes', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(300 * 1024 * 1024)).toBe('300 MB');
  });
});
