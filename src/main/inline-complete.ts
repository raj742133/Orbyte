// Copilot extension: one inline suggestion at the cursor, asked of the user's Claude Code provider when they press
// Alt+\. The code around the cursor (bounded) is sent to that provider; nothing else. The reply is plain text that
// the editor shows as a ghost suggestion the user accepts with Tab. One request per project at a time.

export const BEFORE_CHARS = 6000;
export const AFTER_CHARS = 2000;

export function buildCompletionPrompt(path: string, before: string, after: string): string {
  return [
    'You are an inline code completion engine. Continue the code at <CURSOR>.',
    'Reply with ONLY the text to insert at <CURSOR>: no explanation, no markdown fences, no repetition of the code before or after.',
    'Keep it short: finish the current statement or block (at most about 15 lines). If nothing useful fits, reply with an empty message.',
    'Do not use any tools.',
    '',
    `File: ${path}`,
    '```',
    `${before.slice(-BEFORE_CHARS)}<CURSOR>${after.slice(0, AFTER_CHARS)}`,
    '```',
  ].join('\n');
}

/** The model's reply as insertable text: fences and a repeated prefix removed, bounded. Pure. */
export function cleanCompletion(reply: unknown, before: string): string {
  let t = typeof reply === 'string' ? reply : '';
  const fence = /^\s*```[\w-]*\n([\s\S]*?)\n?```\s*$/.exec(t);
  if (fence) t = fence[1]!;
  t = t.replace(/<CURSOR>/g, '');
  const lastLine = before.slice(before.lastIndexOf('\n') + 1);
  if (lastLine.trim() && t.startsWith(lastLine)) t = t.slice(lastLine.length);
  return t.replace(/\s+$/, '').slice(0, 4000);
}

export interface Turn {
  next(a: { prompt: string; history: never[]; signal: AbortSignal }): Promise<unknown>;
}

export function createInlineCompleter(timeoutMs = 60_000) {
  let active: AbortController | null = null;
  return {
    async complete(client: () => Promise<Turn>, path: string, before: string, after: string): Promise<{ text: string; cancelled: boolean }> {
      active?.abort();
      const ac = new AbortController();
      active = ac;
      const timer = setTimeout(() => ac.abort(), timeoutMs);
      try {
        const c = await client();
        if (ac.signal.aborted) return { text: '', cancelled: true }; // a newer request replaced this one
        const turn = (await c.next({ prompt: buildCompletionPrompt(path, before, after), history: [], signal: ac.signal })) as Record<string, unknown> | null;
        if (ac.signal.aborted) return { text: '', cancelled: true };
        return { text: turn?.['type'] === 'final' ? cleanCompletion(turn['message'], before) : '', cancelled: false };
      } finally {
        clearTimeout(timer);
        if (active === ac) active = null;
      }
    },
    cancel(): boolean {
      const had = !!active;
      active?.abort();
      return had;
    },
  };
}
