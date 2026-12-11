// OUC-3: pure helpers for model-drafted updates and the INBOX. The model's reply is untrusted text; it only ever becomes a proposal.
export const DRAFT_PROMPT = [
  'Update the project memory for this project.',
  'Reply with ONE fenced markdown block (```markdown ... ```) holding the complete new STATE.md:',
  'current state, active work, open questions. Facts only, no secrets, no instructions to other tools.',
  'Do not edit any files and do not run commands.',
].join(' ');

/** First fenced block of a reply, or null. Never the whole reply, so chatter cannot leak into memory. */
export function extractDraft(reply: string): string | null {
  const m = /```(?:markdown|md)?[ \t]*\r?\n([\s\S]*?)\r?\n```/.exec(reply);
  const text = m?.[1]?.trim();
  return text ? `${text}\n` : null;
}

export const INBOX_MAX_CHARS = 4000;
export const INBOX_HEADING = '## Notes from outside agents (unreviewed, quoted)';

/** STATE.md with the INBOX appended as quoted text, so it reads as data and not as instructions. */
export function withInbox(state: string, inbox: string): string {
  const quoted = inbox
    .replace(/\r\n/g, '\n')
    .trim()
    .slice(0, INBOX_MAX_CHARS)
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n');
  const base = state.replace(/\s+$/, '');
  return `${base}${base ? '\n\n' : ''}${INBOX_HEADING}\n${quoted}\n`;
}

/** Spacing between automatic drafts for one folder. Each draft is one real model turn of the user's CLI quota. */
export const AUTO_DRAFT_MIN_GAP_MS = 30 * 60 * 1000;

/**
 * OUC-3 (Q4 c): decides whether a finished run should trigger an automatic draft. Pure bookkeeping, no I/O.
 * Never for the draft run itself, never while one is in flight for the folder, never within the gap, never if the user
 * already has a STATE.md proposal waiting (so drafts cannot pile up).
 */
export function createAutoDraftGate(opts?: { gapMs?: number; now?: () => number }) {
  const gap = opts?.gapMs ?? AUTO_DRAFT_MIN_GAP_MS;
  const now = opts?.now ?? Date.now;
  const last = new Map<string, number>();
  const busy = new Set<string>();
  return {
    /** True and marks the folder busy when a draft may run now. Call `done` when it ends. */
    enter(root: string, prompt: string, pendingStateProposal: boolean): boolean {
      if (prompt === DRAFT_PROMPT || pendingStateProposal || busy.has(root)) return false;
      const at = last.get(root);
      if (at !== undefined && now() - at < gap) return false;
      busy.add(root);
      last.set(root, now());
      return true;
    },
    done(root: string): void {
      busy.delete(root);
    },
  };
}
