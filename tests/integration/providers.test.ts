// Phase 3: provider registry on real node:sqlite plus the IPC handlers.
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../../src/main/persistence/db';
import { createProviderRegistry } from '../../src/main/providers/registry';
import { providerHandlers } from '../../src/main/providers/handlers';
import { ProviderInput } from '../../src/shared/schemas/providers';
import { makeTempDir } from '../fixtures/temp-dirs';

const dbs: Array<DatabaseSync | null> = [];
function fresh() {
  const dir = makeTempDir(join(tmpdir(), 'orbyte-prov-'));
  const r = openDatabase({ file: join(dir, 'orbyte.sqlite'), backupsDir: join(dir, 'backups') });
  dbs.push(r.db);
  return r.db!;
}
afterEach(() => {
  for (const d of dbs.splice(0)) {
    try {
      d?.close();
    } catch {
      /* closed */
    }
  }
});
const GOOD = '00000000-0000-4000-8000-0000000000aa';
const BAD = '00000000-0000-4000-8000-0000000000bb';
const input = { label: 'My Space', kind: 'gradio-space', target: 'owner/space' } as const;

describe('provider registry', () => {
  it('add stores defaults: billing/privacy unknown, every capability unknown', () => {
    const reg = createProviderRegistry(fresh(), () => true);
    const p = reg.add(input);
    expect(p).toMatchObject({ label: 'My Space', billing: 'unknown', privacy: 'unknown', latencyMs: 'unknown', enabled: true, quotaNotice: null });
    for (const k of ['streaming', 'toolCalling', 'vision', 'cancellation'] as const) expect(p.capabilities[k].state).toBe('unknown');
    expect(reg.list()).toHaveLength(1);
  });

  it('rejects bad targets and unknown fields (strict)', () => {
    expect(ProviderInput.safeParse({ ...input, target: 'http://insecure.example' }).success).toBe(false);
    expect(ProviderInput.safeParse({ ...input, target: 'not a target' }).success).toBe(false);
    expect(ProviderInput.safeParse({ ...input, extra: 1 }).success).toBe(false);
    expect(ProviderInput.safeParse({ ...input, target: 'https://x.hf.space' }).success).toBe(true);
  });

  it('a secret reference must exist', () => {
    const reg = createProviderRegistry(fresh(), (id) => id === GOOD);
    expect(() => reg.add({ ...input, secretRefId: BAD })).toThrow(/Secret reference/);
    expect(reg.add({ ...input, secretRefId: GOOD }).secretRefId).toBe(GOOD);
  });

  it('zerogpu gets a quota notice that states only documented facts', () => {
    const reg = createProviderRegistry(fresh(), () => true);
    const a = reg.add({ ...input, kind: 'gradio-zerogpu' });
    expect(a.quotaNotice).toMatch(/2 minutes/);
    const b = reg.add({ ...input, kind: 'gradio-zerogpu', secretRefId: GOOD });
    expect(b.quotaNotice).toMatch(/not documented/);
  });

  it('setEnabled, recordCapability and remove', () => {
    const reg = createProviderRegistry(fresh(), () => true, () => 42);
    const p = reg.add(input);
    expect(reg.setEnabled(p.id, false).enabled).toBe(false);
    const c = reg.recordCapability(p.id, 'streaming', 'supported', 'saw generating events');
    expect(c.capabilities.streaming).toEqual({ state: 'supported', evidence: 'saw generating events', verifiedAt: 42 });
    expect(reg.recordCapability(p.id, 'streaming', 'unknown', 'reset').capabilities.streaming.verifiedAt).toBeNull();
    expect(reg.remove(p.id)).toEqual({ deleted: true });
    expect(reg.remove(p.id)).toEqual({ deleted: false });
    expect(() => reg.get(p.id)).toThrow(/not found/);
  });

  it('corrupt stored capabilities fall back to unknown, never supported', () => {
    const db = fresh();
    const reg = createProviderRegistry(db, () => true);
    const p = reg.add(input);
    db.prepare('UPDATE providers SET capabilities_json = ? WHERE id = ?').run('{"streaming":{"state":"supported"}', p.id);
    expect(reg.get(p.id).capabilities.streaming.state).toBe('unknown');
    db.prepare('UPDATE providers SET capabilities_json = ? WHERE id = ?').run('{"streaming":"yes"}', p.id);
    expect(reg.get(p.id).capabilities.streaming.state).toBe('unknown');
  });

  it('safe mode: reads are empty, writes throw SAFE_MODE', () => {
    const reg = createProviderRegistry(null, () => true);
    expect(reg.list()).toEqual([]);
    expect(() => reg.add(input)).toThrow(/safe mode/i);
    expect(() => reg.remove('x')).toThrow(/safe mode/i);
  });
});

describe('provider handlers', () => {
  it('route reads the real registry and honours the boundaries', async () => {
    const reg = createProviderRegistry(fresh(), () => true);
    const h = providerHandlers(reg);
    const route = async (r: object) => (await h['providers:route'](r as never)) as { selectedProviderId: string | null };
    const req = { prompt: 'hello there', privacyCeiling: 'no-public', billingCeiling: 'free', require: [] };
    expect((await route(req)).selectedProviderId).toBeNull();
    const p = (await h['providers:add']({ ...input, billing: 'free', privacy: 'hosted-private' } as never)) as { id: string };
    const d = await route(req);
    expect(d.selectedProviderId).toBe(p.id);
  });
});
