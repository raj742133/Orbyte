// Fork-at-message slicing and context compaction for chats. Pure functions over Orbyte's own recorded events; model
// text inside the events is untrusted and only ever copied or quoted as text.
import { contextWindowFor, overThreshold } from '../../shared/context-window';

export type Ev = { id?: string; type: string; summary?: string; redactedPayloadJson: string };

const SAFE_SESSION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

export function payloadOf(e: { redactedPayloadJson: string }): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(e.redactedPayloadJson);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** True for an event that is one conversation message (a prompt, or a reply with text). Same rule conversationOf uses. */
export function isMessage(e: Ev): boolean {
  const p = payloadOf(e);
  if (e.type === 'task.created' || e.type === 'user.message') return typeof p['prompt'] === 'string';
  return e.type === 'model.response' && typeof p['message'] === 'string' && p['message'] !== '';
}

/** Events a fork keeps (besides the first prompt): the messages and the facts that label them (which agent ran). */
const FORK_COPY = new Set(['user.message', 'model.response', 'provider.run', 'provider.switched', 'context.compacted']);

export interface ForkSlice {
  /** The first prompt (becomes the fork's task.created). */
  prompt: string | undefined;
  /** Events to append to the fork, in order. */
  copy: Ev[];
  /** Conversation messages in the fork (the first prompt included). */
  messages: number;
  /** True when nothing in the parent comes after the cut (the fork is at the latest message). */
  atLatest: boolean;
  /** Claude Code session of the parent's last run, when the fork is at the latest message and that run was Claude Code. */
  nativeSession: string | null;
}

/**
 * The part of a chat a fork keeps: everything up to and including the message `upToEventId` (the whole chat when
 * omitted). A cut at a reply also keeps that turn's run facts (provider.run comes with the reply), never a later reply.
 * A compaction is kept only when it summarized messages that are all inside the fork.
 */
export function forkSlice(events: readonly Ev[], upToEventId?: string): ForkSlice {
  let cut = events.length - 1;
  if (upToEventId !== undefined) {
    cut = events.findIndex((e) => e.id === upToEventId);
    if (cut < 0 || !isMessage(events[cut]!)) throw new Error('NOT_A_MESSAGE');
  }
  // The rest of the cut message's turn (run reports, switches) up to the next prompt, but no further reply.
  let end = cut + 1;
  while (end < events.length && events[end]!.type !== 'user.message' && events[end]!.type !== 'task.created') end++;
  const atLatest = !events.slice(cut + 1).some(isMessage);
  const first = events.find((e) => e.type === 'task.created');
  const prompt = first ? (payloadOf(first)['prompt'] as string | undefined) : undefined;
  const copy: Ev[] = [];
  let messages = typeof prompt === 'string' ? 1 : 0;
  for (let i = 0; i < end; i++) {
    const e = events[i]!;
    if (e === first || !FORK_COPY.has(e.type)) continue;
    if (i > cut && (e.type === 'model.response' || e.type === 'user.message')) continue;
    if (e.type === 'context.compacted') {
      const covered = payloadOf(e)['covered'];
      if (typeof covered !== 'number' || covered > messages) continue;
    }
    if (isMessage(e)) messages++;
    copy.push(e);
  }
  let nativeSession: string | null = null;
  if (atLatest) {
    const run = [...events.slice(0, end)].reverse().find((e) => e.type === 'provider.run');
    const p = run ? payloadOf(run) : {};
    const sid = p['conversationId'];
    if (p['kind'] === 'claude-code' && p['status'] === 'ok' && typeof sid === 'string' && SAFE_SESSION.test(sid)) nativeSession = sid;
  }
  return { prompt: typeof prompt === 'string' ? prompt : undefined, copy, messages, atLatest, nativeSession };
}

/**
 * The Claude Code session a fork's first follow-up should resume with --fork-session: set by tasks:fork when the fork was
 * made at the latest message of a Claude Code chat, and only until the fork has run once (later turns are seeded as usual).
 */
export function pendingNativeFork(events: readonly Ev[]): string | null {
  let sid: string | null = null;
  for (const e of events) {
    if (e.type === 'fork.created') {
      const s = payloadOf(e)['nativeSession'];
      sid = typeof s === 'string' && SAFE_SESSION.test(s) ? s : null;
    } else if (sid && e.type === 'user.message') return null; // the fork already had a follow-up
    else if (e.type === 'context.compacted' && sid) return null;
  }
  return sid;
}

export interface Compaction {
  summary: string;
  /** How many conversation messages (from the start of the chat) the summary replaces. */
  covered: number;
}

/** The newest compaction of a chat, if any. */
export function lastCompaction(events: readonly Ev[]): Compaction | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type !== 'context.compacted') continue;
    const p = payloadOf(e);
    if (typeof p['summary'] === 'string' && p['summary'] && typeof p['covered'] === 'number' && p['covered'] >= 0) return { summary: p['summary'], covered: p['covered'] };
  }
  return null;
}

export function messageCount(events: readonly Ev[]): number {
  return events.filter(isMessage).length;
}

/**
 * How full the chat's context was after its last run (since the last compaction), and the window it is measured
 * against: the CLI-reported window when there is one, else the table in shared/context-window.ts.
 */
export function contextUsage(events: readonly Ev[], kind: string, model: string | null | undefined): { tokens: number; window: number } | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === 'context.compacted') return null; // nothing ran since the last compaction
    if (e.type !== 'provider.run') continue;
    const p = payloadOf(e);
    // Recorded by tasks.ts onRun as contextUsed (Claude: the last call's prompt size) / inputUsed (agy: the run's input).
    const tokens = typeof p['contextUsed'] === 'number' ? p['contextUsed'] : typeof p['inputUsed'] === 'number' ? p['inputUsed'] : null;
    if (!tokens) return null;
    const reported = typeof p['contextWindow'] === 'number' && p['contextWindow'] > 0 ? p['contextWindow'] : null;
    const runKind = typeof p['kind'] === 'string' ? p['kind'] : kind;
    const runModel = typeof p['model'] === 'string' ? p['model'] : model;
    return { tokens, window: reported ?? contextWindowFor(runKind, runModel) };
  }
  return null;
}

/** Auto-compaction decision for the next turn of a chat. */
export function shouldAutoCompact(events: readonly Ev[], kind: string, model: string | null | undefined, opts: { auto: boolean; percent: number }): { tokens: number; window: number } | null {
  if (!opts.auto) return null;
  const u = contextUsage(events, kind, model);
  if (!u || !overThreshold(u.tokens, u.window, opts.percent)) return null;
  // Something must be left to summarize beyond what is already summarized.
  const done = lastCompaction(events)?.covered ?? 0;
  return messageCount(events) - done >= 2 ? u : null;
}

/** The instruction for the summary job. The conversation itself goes in as quoted history lines. */
export const COMPACT_PROMPT = [
  'Summarize the conversation above so it can replace the full transcript as context for continuing this same chat.',
  'Keep: the user\'s goals and requirements, decisions made, facts and names (files, functions, values) that later turns rely on, what was changed, and open questions or next steps.',
  'Drop pleasantries and repetition. Write plain prose or short bullet points, at most about 400 words. Do not call tools, do not propose file changes, and do not answer anything new.',
].join('\n');

/** Max characters of transcript handed to the summary job (the CLIs' prompt caps are 60K characters). */
export const COMPACT_INPUT_CHARS = 48_000;
