// Pure text helpers for the notepad's dictation: where spoken words go in the note, with sensible spacing.

/** The note's file, at the project root, so it is saved in the project (and shows up in Git like any other file). */
export const NOTES_PATH = 'NOTES.md';
/** The largest note the notepad edits (workspace writes are capped at 1,000,000 characters). */
export const MAX_NOTE = 200_000;

export interface Spliced {
  text: string;
  /** Where the caret belongs afterwards: the end of the spoken words. */
  caret: number;
}

/** Puts `spoken` between `before` and `after`, adding a single space on each side only where the neighbours need one. */
export function splice(before: string, after: string, spoken: string): Spliced {
  const lead = before && spoken && !/\s$/.test(before) ? ' ' : '';
  const tail = after && spoken && !/^\s/.test(after) ? ' ' : '';
  const text = before + lead + spoken + tail + after;
  return { text: text.slice(0, MAX_NOTE), caret: Math.min(MAX_NOTE, before.length + lead.length + spoken.length) };
}

/** Appends one line to a note, keeping a blank-line-free list ("- item"); used by tests and the "add line" path. */
export function appendLine(text: string, line: string): string {
  const body = text.replace(/\s+$/, '');
  return body ? `${body}\n${line}\n` : `${line}\n`;
}
