// Pure part of the background-image setting, kept apart so unit tests can import it without the DOM.
export const MIN_STRENGTH = 4;
export const MAX_STRENGTH = 40;
export const clampStrength = (n: unknown): number => {
  const v = typeof n === 'number' ? n : Number(n);
  return Number.isFinite(v) ? Math.min(MAX_STRENGTH, Math.max(MIN_STRENGTH, Math.round(v))) : 14;
};
