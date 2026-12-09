// Context-window sizes for auto-compaction, in ONE place. Used only when the CLI does not report the window itself
// (Claude Code reports `contextWindow` per model in its stream-json `result.modelUsage`; Antigravity reports nothing).
// Sizes are deliberately conservative (the smaller documented size of the family), so compaction happens early, not late.
//
// Sources (checked 2026-12-09, see docs/CHANGELOG-DECISIONS.md):
//  - Claude: Anthropic's model docs list a 200K-token context window as the standard size for current Claude models
//    (some offer 1M as an opt-in beta; 200K is the conservative choice). The live CLI value wins when it is reported.
//  - Gemini (Antigravity): Google's Gemini API model docs list 1,048,576 input tokens for Gemini 2.5 / 3 models. No size
//    is published for "gemini-4-hydrogen"; the same family size is assumed. agy reports per-run input tokens only.
//  - Anything else: 128K, a floor no current coding model is below.
// The threshold (percent of the window) is the user's setting `compactAt`; tests force a low one.

export const CLAUDE_CONTEXT_WINDOW = 200_000;
export const GEMINI_CONTEXT_WINDOW = 1_000_000;
export const FALLBACK_CONTEXT_WINDOW = 128_000;
export const DEFAULT_COMPACT_PERCENT = 75;

/** The window to assume for a provider kind and model id when the CLI did not report one. */
export function contextWindowFor(kind: string | null | undefined, model: string | null | undefined): number {
  const m = (model ?? '').toLowerCase();
  if (/^claude|opus|sonnet|haiku|fable/.test(m) || (kind === 'claude-code' && !m)) return CLAUDE_CONTEXT_WINDOW;
  if (/^gemini/.test(m) || (kind === 'agent-cli' && !m)) return GEMINI_CONTEXT_WINDOW;
  if (kind === 'claude-code') return CLAUDE_CONTEXT_WINDOW;
  if (kind === 'agent-cli') return GEMINI_CONTEXT_WINDOW;
  return FALLBACK_CONTEXT_WINDOW;
}

/** True when `tokens` is at or over `percent` of `window`. Unknown or zero tokens never trigger. */
export function overThreshold(tokens: number | null | undefined, window: number, percent: number): boolean {
  if (!tokens || tokens <= 0 || !window || window <= 0) return false;
  return tokens >= (window * Math.min(Math.max(percent, 1), 99)) / 100;
}
