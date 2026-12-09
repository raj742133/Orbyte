// Antigravity CLI (`agy`) model ids, verified with agy 1.5.25 on 2026-12-08 (`agy models`).
// `agy models` lists gemini-4-hydrogen-low/-medium/-high/-xhigh; the base id `gemini-4-hydrogen` with `--effort`
// also ran. A slug that already names an effort must never be combined with `--effort` (the CLI rejects the pair).
// Shared by main (argument building) and the renderer (pickers). No I/O.

export const AGY_BASE_MODEL = 'gemini-4-hydrogen';
/** Efforts the Hydrogen model accepts through `--effort` (`max` is accepted by the flag but not listed as a tier). */
export const AGY_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;
export type AgyEffort = (typeof AGY_EFFORTS)[number];

/** Picker entries. The base id comes first (effort chosen separately); fixed-effort slugs stay selectable for saved settings. */
export const AGY_MODELS: ReadonlyArray<readonly [string, string]> = [
  [AGY_BASE_MODEL, 'Gemini 4 Hydrogen'],
  ['gemini-4-hydrogen-low', 'Gemini 4 Hydrogen (fixed low)'],
  ['gemini-4-hydrogen-medium', 'Gemini 4 Hydrogen (fixed medium)'],
  ['gemini-4-hydrogen-high', 'Gemini 4 Hydrogen (fixed high)'],
  ['gemini-4-hydrogen-xhigh', 'Gemini 4 Hydrogen (fixed xhigh)'],
];

/** True when the model slug already encodes an effort tier, so `--effort` must not be passed with it. */
export function slugHasEffort(model: string | null | undefined): boolean {
  return /-(low|medium|high|xhigh)$/.test(model ?? '');
}

/** Short display, e.g. "Hydrogen high" or "Hydrogen (fixed xhigh)"; other ids are shown as given. */
export function agyModelLabel(model: string | null | undefined, effort?: string | null): string {
  const m = model || AGY_BASE_MODEL;
  const fixed = /^gemini-4-hydrogen-(low|medium|high|xhigh)$/.exec(m);
  if (fixed) return `Hydrogen ${fixed[1]}`;
  if (m === AGY_BASE_MODEL) return effort ? `Hydrogen ${effort}` : 'Hydrogen';
  return effort && !slugHasEffort(m) ? `${m} ${effort}` : m;
}
