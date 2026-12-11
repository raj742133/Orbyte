// Provider registry (Phase 3). Persists providers; every capability starts `unknown` and only changes with evidence.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AppError } from '../errors';
import {
  AgentCliTarget,
  ClaudeCodeTarget,
  parseAgentCliTarget,
  Provider,
  ProviderCapabilities,
  ProviderInput,
  unknownCapabilities,
  type CapabilityKey,
} from '../../shared/schemas/providers';

type Row = {
  id: string;
  label: string;
  kind: string;
  target: string;
  secret_ref_id: string | null;
  billing: string;
  privacy: string;
  latency_ms: number | null;
  enabled: number;
  capabilities_json: string;
  created_at: number;
};

/** The docs do not say how a client-passed token is attributed, so the notice states only what is documented. */
export function quotaNotice(kind: Provider['kind'], hasToken: boolean, target = ''): string | null {
  if (kind === 'agent-cli') {
    const t = parseAgentCliTarget(target);
    const mode = t.ok ? t.value.mode : 'unknown';
    if (mode === 'login') {
      return "Antigravity CLI, signed-in mode: runs use your Google plan's quota through the `agy` CLI. Google's terms say wrapping `agy` in third-party apps is not supported on consumer plans and may lead to account suspension. You acknowledged this risk when adding the provider.";
    }
    if (mode === 'api-key') return 'Antigravity CLI with a Gemini API key: runs are billed or limited by that key. The CLI also needs modelProvider "gemini" in its own settings.';
    if (mode === 'adc') return 'Antigravity CLI with Google Cloud credentials: runs are billed to the Cloud project that credentials point at.';
    return 'Antigravity CLI: the target could not be read, so the quota source is unknown.';
  }
  if (kind === 'claude-code') {
    return "Claude CLI: runs use the plan or key the `claude` CLI is signed in with. Using a claude.ai plan through a third-party app is a grey area in Anthropic's terms (an API key is the documented path). The CLI also runs your own Claude settings and hooks. You acknowledged this when adding the provider.";
  }
  if (kind !== 'gradio-zerogpu') return null;
  return hasToken
    ? 'ZeroGPU: calls made with your Hugging Face token may use your daily GPU quota (documented tiers: 2 min unauthenticated, 5 min free, 40 min PRO). How a client-passed token is counted is not documented.'
    : 'ZeroGPU: unauthenticated calls get the smallest daily quota (documented: 2 minutes) at low priority.';
}

function toProvider(r: Row): Provider {
  let caps: ProviderCapabilities = unknownCapabilities();
  try {
    const parsed = ProviderCapabilities.safeParse(JSON.parse(r.capabilities_json));
    if (parsed.success) caps = parsed.data; // corrupt stored capabilities fall back to unknown, never to supported
  } catch {
    /* keep unknown */
  }
  const kind = r.kind as Provider['kind'];
  return Provider.parse({
    id: r.id,
    label: r.label,
    kind,
    target: r.target,
    secretRefId: r.secret_ref_id,
    billing: r.billing,
    privacy: r.privacy,
    latencyMs: r.latency_ms ?? 'unknown',
    enabled: r.enabled === 1,
    capabilities: caps,
    quotaNotice: quotaNotice(kind, r.secret_ref_id !== null, r.target),
    createdAt: Number(r.created_at),
  });
}

export interface ProviderRegistry {
  list(): Provider[];
  get(id: string): Provider;
  add(input: ProviderInput): Provider;
  remove(id: string): { deleted: boolean };
  setEnabled(id: string, enabled: boolean): Provider;
  /** Record a verified capability. `unknown` evidence is how a capability is reset. */
  recordCapability(id: string, key: CapabilityKey, state: 'supported' | 'unsupported' | 'unknown', evidence: string): Provider;
}

export function createProviderRegistry(
  db: DatabaseSync | null,
  hasSecret: (id: string) => boolean,
  now: () => number = Date.now,
): ProviderRegistry {
  const need = (): DatabaseSync => {
    if (!db) throw new AppError('SAFE_MODE', 'Providers cannot be changed in safe mode');
    return db;
  };
  const rows = (): Row[] => {
    if (!db) return [];
    try {
      return db.prepare('SELECT * FROM providers ORDER BY created_at, id').all() as Row[];
    } catch {
      return [];
    }
  };
  const get = (id: string): Provider => {
    const r = db?.prepare('SELECT * FROM providers WHERE id = ?').get(id) as Row | undefined;
    if (!r) throw new AppError('PROVIDER_NOT_FOUND', 'Provider not found');
    return toProvider(r);
  };

  return {
    list: () => rows().map(toProvider),
    get,
    add(raw) {
      const input = ProviderInput.parse(raw);
      const d = need();
      if (input.secretRefId && !hasSecret(input.secretRefId)) throw new AppError('NOT_FOUND', 'Secret reference not found');
      const id = randomUUID();
      d.prepare(
        'INSERT INTO providers (id, label, kind, target, secret_ref_id, billing, privacy, latency_ms, enabled, capabilities_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)',
      ).run(
        id,
        input.label,
        input.kind,
        // Stored normalised (defaults applied) so a later read never depends on schema defaults.
        input.kind === 'agent-cli'
          ? JSON.stringify(AgentCliTarget.parse(JSON.parse(input.target)))
          : input.kind === 'claude-code'
            ? JSON.stringify(ClaudeCodeTarget.parse(JSON.parse(input.target)))
            : input.target,
        input.secretRefId ?? null,
        input.billing,
        input.privacy,
        input.latencyMs === 'unknown' ? null : input.latencyMs,
        JSON.stringify(unknownCapabilities()),
        now(),
      );
      return get(id);
    },
    remove(id) {
      const r = need().prepare('DELETE FROM providers WHERE id = ?').run(id);
      return { deleted: Number(r.changes) > 0 };
    },
    setEnabled(id, enabled) {
      get(id);
      need().prepare('UPDATE providers SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id);
      return get(id);
    },
    recordCapability(id, key, state, evidence) {
      const p = get(id);
      const caps: ProviderCapabilities = {
        ...p.capabilities,
        [key]: { state, evidence: evidence.slice(0, 500), verifiedAt: state === 'unknown' ? null : now() },
      };
      need().prepare('UPDATE providers SET capabilities_json = ? WHERE id = ?').run(JSON.stringify(ProviderCapabilities.parse(caps)), id);
      return get(id);
    },
  };
}
