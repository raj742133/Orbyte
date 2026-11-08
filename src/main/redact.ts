// Core redactor (SECURITY R8 / P2-7). Known token patterns plus exact values of registered secrets.
// Registered values live in main-process memory only and are never persisted.

const PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bhf_[A-Za-z0-9]{30,}\b/g, // Hugging Face
  /\bsk-ant-[A-Za-z0-9_-]{20,}/g, // Anthropic
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, // OpenAI-style
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, // GitHub classic
  /\bgithub_pat_[A-Za-z0-9_]{40,}\b/g, // GitHub fine-grained
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\bAIza[0-9A-Za-z_-]{35}\b/g, // Google API key
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/g,
];

export const REDACTED = '[REDACTED]';
const MIN_SECRET_LENGTH = 8;

/** Starts of the token patterns above; a stream tail that could still grow into one is held back. */
const PATTERN_STARTS = ['hf_', 'sk-', 'gh', 'github_pat_', 'AKIA', 'AIza', 'xox', 'Bearer', 'Basic', '-----BEGIN'];
const TAIL_RUN = /(?:\b(?:Bearer|Basic)\s+)?[A-Za-z0-9._~+/=-]*$/;
/** A tail longer than this is released anyway; real keys and tokens are far shorter. */
export const MAX_HOLDBACK = 16 * 1024;
/** Shorter prefixes of a registered secret are not pinned: they would stall ordinary output ending in one letter. */
export const MIN_PINNED_PREFIX = 4;

export interface Redactor {
  register(value: string): void;
  redact(text: string): string;
  /**
   * For streamed output: how many trailing characters of `text` to keep back until more arrives,
   * because they may be the start of a secret. Emitting `text.slice(0, -n)` never cuts a complete match.
   */
  holdback(text: string): number;
  /**
   * The part of holdback() that comes from registered secrets only: a trailing run that is a proper prefix
   * (at least MIN_PINNED_PREFIX characters) of one. The exact value is known, so streamed output keeps this
   * back however long the gap, until more output arrives or the stream ends.
   */
  pinned(text: string): number;
}

export function createRedactor(): Redactor {
  const secrets = new Set<string>();

  /** [start, end) of every complete match in text. */
  const matches = (text: string): [number, number][] => {
    const out: [number, number][] = [];
    for (const s of secrets) for (let i = text.indexOf(s); i !== -1; i = text.indexOf(s, i + 1)) out.push([i, i + s.length]);
    for (const p of PATTERNS) for (const m of text.matchAll(p)) out.push([m.index, m.index + m[0].length]);
    return out;
  };

  const pinnedLen = (text: string): number => {
    let best = 0;
    for (const s of secrets) {
      for (let k = Math.min(s.length - 1, text.length); k >= Math.max(MIN_PINNED_PREFIX, best + 1); k--) {
        if (text.endsWith(s.slice(0, k))) {
          best = k;
          break;
        }
      }
    }
    return best;
  };

  return {
    pinned: pinnedLen,
    register(value) {
      if (value.length >= MIN_SECRET_LENGTH) secrets.add(value);
    },
    holdback(text) {
      let cut = text.length;
      // Longest suffix that is a proper prefix of a registered secret.
      for (const s of secrets) {
        for (let k = Math.min(s.length - 1, text.length); k > 0; k--) {
          if (text.endsWith(s.slice(0, k))) {
            cut = Math.min(cut, text.length - k);
            break;
          }
        }
      }
      // Trailing token-like run that starts like (or could become) a known pattern.
      const run = TAIL_RUN.exec(text)?.[0] ?? '';
      const word = run.replace(/^(?:Bearer|Basic)\s+/, '');
      if (run && (run !== word || PATTERN_STARTS.some((p) => word.startsWith(p) || p.startsWith(word)))) {
        cut = Math.min(cut, text.length - run.length);
      }
      // An unterminated private-key block.
      const begin = text.lastIndexOf('-----BEGIN');
      if (begin !== -1 && !text.includes('-----END', begin)) cut = Math.min(cut, begin);
      // Never split a complete match: move the cut to its start.
      for (let moved = true; moved; ) {
        moved = false;
        for (const [a, b] of matches(text)) {
          if (a < cut && b > cut) {
            cut = a;
            moved = true;
          }
        }
      }
      const hold = text.length - cut;
      return hold > MAX_HOLDBACK ? 0 : hold;
    },
    redact(text) {
      let out = text;
      // Longest first so a secret that contains another is fully removed.
      for (const s of [...secrets].sort((a, b) => b.length - a.length)) out = out.split(s).join(REDACTED);
      for (const p of PATTERNS) out = out.replace(p, (_m, scheme: unknown) => (typeof scheme === 'string' ? `${scheme} ${REDACTED}` : REDACTED));
      return out;
    },
  };
}

/** Process-wide redactor used by the logger and the IPC router. */
export const redactor = createRedactor();

export function log(level: 'info' | 'warn' | 'error', message: string, r: Redactor = redactor): void {
  const line = `[orbyte] ${level}: ${r.redact(message)}`;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}
