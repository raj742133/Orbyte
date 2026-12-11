// Splits a chat's recorded events into turns (one prompt and what followed) and says which agent answered each turn.
// Pure; every field comes from Orbyte's records and is shown as plain text.
import { agyModelLabel } from '../../shared/agy-models';

type Ev = { id: string; type: string; summary: string; redactedPayloadJson: string };

export interface TurnAgent {
  kind: 'claude-code' | 'agent-cli' | null;
  model: string | null;
  effort: string | null;
  /** Set when auto-route decided this turn. */
  routeReason: string | null;
  /** Set when this turn switched provider. */
  switched: 'manual' | 'auto' | null;
}
export interface Turn<E extends Ev = Ev> {
  asked: string;
  replies: string[];
  events: E[];
  agent: TurnAgent;
  /** True when the turn's run reported a failure (an `error` event or a failed provider.run). */
  failed: boolean;
}

const json = (s: string): Record<string, unknown> => {
  try {
    const v: unknown = JSON.parse(s);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};
const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
const asKind = (v: unknown): TurnAgent['kind'] => (v === 'claude-code' || v === 'agent-cli' ? v : null);

export function agentOf(events: readonly Ev[]): TurnAgent {
  const a: TurnAgent = { kind: null, model: null, effort: null, routeReason: null, switched: null };
  for (const e of events) {
    const p = json(e.redactedPayloadJson);
    if (e.type === 'route.decided') {
      a.kind = asKind(p['kind']) ?? a.kind;
      a.routeReason = str(p['reason']);
      a.model = str(p['model']) ?? a.model;
      a.effort = str(p['effort']) ?? a.effort;
    } else if (e.type === 'provider.switched') {
      a.kind = asKind(p['toKind']) ?? a.kind;
      a.switched = p['reason'] === 'auto' ? 'auto' : 'manual';
      a.model = str(p['model']) ?? a.model;
      a.effort = str(p['effort']) ?? a.effort;
    } else if (e.type === 'provider.run') {
      a.kind = asKind(p['kind']) ?? (/^Claude/i.test(e.summary) ? 'claude-code' : /^Antigravity/i.test(e.summary) ? 'agent-cli' : a.kind);
      a.model = str(p['model']) ?? a.model;
      a.effort = str(p['effort']) ?? a.effort;
    }
  }
  return a;
}

export function turnsOf<E extends Ev>(events: readonly E[]): Turn<E>[] {
  const out: Turn<E>[] = [];
  for (const e of events) {
    const p = json(e.redactedPayloadJson);
    if (e.type === 'task.created' || e.type === 'user.message') {
      out.push({ asked: str(p['prompt']) ?? '', replies: [], events: [e], agent: agentOf([]), failed: false });
      continue;
    }
    const cur = out[out.length - 1] ?? out[out.push({ asked: '', replies: [], events: [], agent: agentOf([]), failed: false }) - 1]!;
    cur.events.push(e);
    if (e.type === 'model.response') {
      const m = str(p['message']);
      if (m) cur.replies.push(m);
    }
  }
  for (const t of out) {
    t.agent = agentOf(t.events);
    t.failed = t.events.some((e) => e.type === 'error' || (e.type === 'provider.run' && json(e.redactedPayloadJson)['status'] === 'failed'));
  }
  return out;
}

/** "Antigravity · Hydrogen high" / "Claude Code · claude-opus-5" for a message header. */
export function agentModelLabel(a: TurnAgent): string {
  if (a.kind === 'agent-cli') return agyModelLabel(a.model, a.effort);
  if (a.kind === 'claude-code') return [a.model, a.effort].filter(Boolean).join(' · ');
  return '';
}

/** Splits text on ``` fences: odd parts are code. The info string (language) is dropped from the code. */
export function splitFences(text: string): { code: boolean; text: string; lang: string }[] {
  const parts = text.split(/```/);
  if (parts.length < 3) return [{ code: false, text, lang: '' }];
  return parts
    .map((t, i) => {
      if (i % 2 === 0 || i === parts.length - 1) return { code: false, text: i % 2 === 0 ? t : '```' + t, lang: '' };
      const m = /^([\w+#.-]{0,20})\n/.exec(t);
      return { code: true, text: (m ? t.slice(m[0].length) : t).replace(/\n$/, ''), lang: m?.[1] ?? '' };
    })
    .filter((p) => p.code || p.text.trim() !== '');
}
