// Message actions (Fork from here, Ask in side chat), compaction dividers and the side chat's "Bring back" draft.
// Pure helpers over Orbyte's recorded events; model text is only ever shown as plain text.
import type { Turn } from './assistant-turns';

type Ev = { id: string; type: string; summary: string; redactedPayloadJson: string };

const json = (s: string): Record<string, unknown> => {
  try {
    const v: unknown = JSON.parse(s);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

/** The recorded event of a turn's user message (what "Fork from here" on the user bubble cuts at). */
export function userEventId<E extends Ev>(t: Turn<E>): string | null {
  const e = t.events[0];
  return e && (e.type === 'task.created' || e.type === 'user.message') ? e.id : null;
}

/** The turn's last reply event with text (the assistant bubble's cut point), or null when it has no reply. */
export function lastReplyEventId<E extends Ev>(t: Turn<E>): string | null {
  for (let i = t.events.length - 1; i >= 0; i--) {
    const e = t.events[i]!;
    if (e.type === 'model.response' && typeof json(e.redactedPayloadJson)['message'] === 'string' && json(e.redactedPayloadJson)['message']) return e.id;
  }
  return null;
}

export interface CompactionMark {
  id: string;
  /** Messages from the start of the chat that the summary replaces. */
  covered: number;
  /** Messages newly summarized by this compaction. */
  summarized: number;
  summary: string;
  auto: boolean;
}

export function compactionsOf(events: readonly Ev[]): CompactionMark[] {
  const out: CompactionMark[] = [];
  for (const e of events) {
    if (e.type !== 'context.compacted') continue;
    const p = json(e.redactedPayloadJson);
    if (typeof p['summary'] !== 'string' || typeof p['covered'] !== 'number') continue;
    out.push({ id: e.id, covered: p['covered'], summarized: typeof p['summarized'] === 'number' ? p['summarized'] : p['covered'], summary: p['summary'], auto: p['auto'] === true });
  }
  return out;
}

/**
 * Where each compaction divider goes: before the first turn whose messages start at or after the compaction's cut
 * (key = that turn's index), or after the last turn (key = turns.length). Message counting matches main's.
 */
export function dividerSlots<E extends Ev>(turns: readonly Turn<E>[], marks: readonly CompactionMark[]): Map<number, CompactionMark[]> {
  const starts: number[] = [];
  let n = 0;
  for (const t of turns) {
    starts.push(n);
    const asked = t.events[0] && (t.events[0].type === 'task.created' || t.events[0].type === 'user.message') ? 1 : 0;
    n += asked + t.replies.length;
  }
  const out = new Map<number, CompactionMark[]>();
  for (const m of marks) {
    let at = starts.findIndex((s) => s >= m.covered);
    if (at < 0) at = turns.length;
    out.set(at, [...(out.get(at) ?? []), m]);
  }
  return out;
}

/** The side chat's id-independent parts: the quote it was opened with, and where its own turns begin. */
export function sideInfo(events: readonly Ev[]): { quote: string; firstOwnTurn: number } | null {
  let quote: string | null = null;
  let turnsBefore = 0;
  for (const e of events) {
    if (e.type === 'task.created' || e.type === 'user.message') turnsBefore++;
    if (e.type === 'chat.side') {
      const q = json(e.redactedPayloadJson)['quote'];
      quote = typeof q === 'string' ? q : '';
      break;
    }
  }
  return quote === null ? null : { quote, firstOwnTurn: turnsBefore };
}

/** Draft for the main composer from a side chat's answer: a short quote, never sent automatically. */
export function bringBackText(answer: string, question?: string): string {
  const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n).trimEnd()}…` : s);
  const quoted = clip(answer.trim(), 1200)
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n');
  return `${question?.trim() ? `From a side chat ("${clip(question.trim().replace(/\s+/g, ' '), 120)}"):` : 'From a side chat:'}\n${quoted}\n\n`;
}

/** A short quote of a message for the side chat (the start of it). */
export function quoteOf(text: string): string {
  const t = text.trim();
  return t.length > 1500 ? `${t.slice(0, 1500).trimEnd()}…` : t;
}
