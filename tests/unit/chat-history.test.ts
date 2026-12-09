import { describe, expect, it } from 'vitest';
import { contextUsage, forkSlice, lastCompaction, messageCount, pendingNativeFork, shouldAutoCompact } from '../../src/main/agent/chat-history';
import { conversationOf } from '../../src/main/agent/tasks';
import { contextWindowFor, overThreshold, CLAUDE_CONTEXT_WINDOW, GEMINI_CONTEXT_WINDOW } from '../../src/shared/context-window';

let n = 0;
const ev = (type: string, payload: object) => ({ id: `e${++n}`, type, summary: type, redactedPayloadJson: JSON.stringify(payload) });
const run = (kind: string, extra: object = {}) => ev('provider.run', { kind, status: 'ok', conversationId: 'sess-9', model: null, ...extra });

function chat() {
  const created = ev('task.created', { prompt: 'q1' });
  const run1 = run('claude-code');
  const a1 = ev('model.response', { message: 'a1' });
  const u2 = ev('user.message', { prompt: 'q2' });
  const run2 = run('agent-cli', { conversationId: 'conv-2' });
  const a2 = ev('model.response', { message: 'a2' });
  const tool = ev('tool.call', {});
  return { events: [created, run1, a1, u2, run2, a2, tool], created, a1, u2, a2, run1 };
}

describe('forkSlice', () => {
  it('cuts at a reply: keeps that turn and its run facts, not later messages', () => {
    const c = chat();
    const s = forkSlice(c.events, c.a1.id);
    expect(s.prompt).toBe('q1');
    expect(s.copy.map((e) => e.type)).toEqual(['provider.run', 'model.response']);
    expect(s.messages).toBe(2);
    expect(s.atLatest).toBe(false);
    expect(s.nativeSession).toBeNull();
  });

  it('cuts at a user message: the prompt without its reply', () => {
    const c = chat();
    const s = forkSlice(c.events, c.u2.id);
    expect(s.copy.map((e) => e.type)).toEqual(['provider.run', 'model.response', 'user.message', 'provider.run']);
    expect(s.messages).toBe(3);
  });

  it('a whole-chat fork whose last run was Claude Code offers the session for --fork-session', () => {
    const c = chat();
    expect(forkSlice(c.events).nativeSession).toBeNull(); // last run was Antigravity
    const claudeChat = [c.created, c.run1, c.a1];
    const s = forkSlice(claudeChat);
    expect(s.atLatest).toBe(true);
    expect(s.nativeSession).toBe('sess-9');
    // A cut at the last message is "latest" too.
    expect(forkSlice(claudeChat, c.a1.id).nativeSession).toBe('sess-9');
    // A failed or unsafe session id is not offered.
    expect(forkSlice([c.created, run('claude-code', { status: 'failed' }), c.a1]).nativeSession).toBeNull();
    expect(forkSlice([c.created, run('claude-code', { conversationId: '-rf' }), c.a1]).nativeSession).toBeNull();
  });

  it('rejects an unknown id or a non-message event', () => {
    const c = chat();
    expect(() => forkSlice(c.events, 'nope')).toThrow();
    expect(() => forkSlice(c.events, c.run1.id)).toThrow();
  });

  it('keeps a compaction only when everything it summarized is in the fork', () => {
    const c = chat();
    const comp = ev('context.compacted', { summary: 'S', covered: 2 });
    const events = [c.created, c.run1, c.a1, c.u2, comp, c.a2];
    expect(forkSlice(events, c.a1.id).copy.some((e) => e.type === 'context.compacted')).toBe(false);
    expect(forkSlice(events).copy.some((e) => e.type === 'context.compacted')).toBe(true);
  });
});

describe('pendingNativeFork', () => {
  it('is the fork session until the fork has had a follow-up', () => {
    const fc = ev('fork.created', { nativeSession: 'sess-1' });
    expect(pendingNativeFork([ev('task.created', { prompt: 'x' }), fc])).toBe('sess-1');
    expect(pendingNativeFork([fc, ev('user.message', { prompt: 'y' })])).toBeNull();
    expect(pendingNativeFork([ev('fork.created', { nativeSession: null })])).toBeNull();
    expect(pendingNativeFork([])).toBeNull();
  });
});

describe('context usage and the auto-compaction threshold', () => {
  it('uses the CLI-reported window when present, else the table (both providers)', () => {
    expect(contextUsage([run('claude-code', { contextUsed: 150_000, contextWindow: 200_000 })], 'claude-code', null)).toEqual({ tokens: 150_000, window: 200_000 });
    expect(contextUsage([run('agent-cli', { inputUsed: 500_000 })], 'agent-cli', 'gemini-4-hydrogen')).toEqual({ tokens: 500_000, window: GEMINI_CONTEXT_WINDOW });
    expect(contextUsage([run('claude-code', { contextUsed: 10 })], 'claude-code', 'claude-opus-5')).toEqual({ tokens: 10, window: CLAUDE_CONTEXT_WINDOW });
    expect(contextUsage([run('claude-code')], 'claude-code', null)).toBeNull();
    // Nothing ran since the last compaction.
    expect(contextUsage([run('claude-code', { contextUsed: 190_000 }), ev('context.compacted', { summary: 's', covered: 1 })], 'claude-code', null)).toBeNull();
  });

  it('triggers at the threshold, only when on and with something new to summarize', () => {
    const events = [ev('task.created', { prompt: 'q' }), run('claude-code', { contextUsed: 150_000, contextWindow: 200_000 }), ev('model.response', { message: 'a' })];
    expect(shouldAutoCompact(events, 'claude-code', null, { auto: true, percent: 75 })).toEqual({ tokens: 150_000, window: 200_000 });
    expect(shouldAutoCompact(events, 'claude-code', null, { auto: true, percent: 80 })).toBeNull();
    expect(shouldAutoCompact(events, 'claude-code', null, { auto: false, percent: 1 })).toBeNull();
    expect(shouldAutoCompact(events.slice(0, 2), 'claude-code', null, { auto: true, percent: 1 })).toBeNull(); // one message only
  });

  it('table and threshold helpers', () => {
    expect(contextWindowFor('claude-code', null)).toBe(CLAUDE_CONTEXT_WINDOW);
    expect(contextWindowFor('agent-cli', 'gemini-4-hydrogen-high')).toBe(GEMINI_CONTEXT_WINDOW);
    expect(contextWindowFor(null, 'unknown-model')).toBe(128_000);
    expect(overThreshold(75, 100, 75)).toBe(true);
    expect(overThreshold(74, 100, 75)).toBe(false);
    expect(overThreshold(0, 100, 1)).toBe(false);
  });
});

describe('conversationOf with compaction and side chats', () => {
  it('replaces the summarized messages with the summary and keeps the newer ones', () => {
    const events = [ev('task.created', { prompt: 'q1' }), ev('model.response', { message: 'a1' }), ev('user.message', { prompt: 'q2' }), ev('context.compacted', { summary: 'SUM', covered: 2 }), ev('model.response', { message: 'a2' })];
    expect(messageCount(events)).toBe(4);
    expect(lastCompaction(events)).toEqual({ summary: 'SUM', covered: 2 });
    const out = conversationOf(events);
    expect(out[0]).toBe('Summary of the earlier conversation (2 messages, compacted to save context): SUM');
    expect(out.slice(1)).toEqual(['Earlier, the user asked: q2', 'Earlier, you replied: a2']);
    expect(out.join('\n')).not.toContain('q1');
  });

  it('adds the side-chat instruction with the quote', () => {
    const out = conversationOf([ev('task.created', { prompt: 'q1' }), ev('model.response', { message: 'a1' }), ev('chat.side', { parentTaskId: 'p', quote: 'the quoted bit' })]);
    expect(out.at(-1)).toContain('This is a side chat');
    expect(out.at(-1)).toContain('"""the quoted bit"""');
  });
});
