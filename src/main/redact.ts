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

export interface Redactor {
  register(value: string): void;
  redact(text: string): string;
}

export function createRedactor(): Redactor {
  const secrets = new Set<string>();
  return {
    register(value) {
      if (value.length >= MIN_SECRET_LENGTH) secrets.add(value);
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
