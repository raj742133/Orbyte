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
