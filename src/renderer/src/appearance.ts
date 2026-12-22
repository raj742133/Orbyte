// Appearance extras (Drift parity): a background image shown faintly behind the whole UI, and how strong it is.
// A per-computer UI preference in localStorage. The image is shrunk to a JPEG data URL; it never leaves the renderer.
export const BG_KEY = 'orbyte:bg-image';
export const BG_STRENGTH_KEY = 'orbyte:bg-strength';
import { clampStrength } from './bg-strength';
import { PALETTES, type Palette } from './palettes';
export { PALETTES, type Palette } from './palettes';
export { clampStrength, MAX_STRENGTH, MIN_STRENGTH } from './bg-strength';

const read = (k: string): string | null => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};

// Colour themes: a set of hues for the whole app, each with a dark and a light variant (styles/palettes.css).
export const PALETTE_KEY = 'orbyte:palette';
const paletteListeners = new Set<() => void>();

export function getPalette(): Palette {
  const saved = read(PALETTE_KEY);
  return PALETTES.find((p) => p.id === saved)?.id ?? 'orbyte';
}

/** The default look carries no data-palette, so its own tokens apply untouched. */
export function applyPalette(root: HTMLElement = document.documentElement): void {
  const p = getPalette();
  if (p === 'orbyte') delete root.dataset['palette'];
  else root.dataset['palette'] = p;
}

export function setPalette(p: Palette): void {
  try { localStorage.setItem(PALETTE_KEY, p); } catch { /* ignore */ }
  applyPalette();
  for (const l of paletteListeners) l();
}

export function subscribePalette(listener: () => void): () => void {
  paletteListeners.add(listener);
  return () => paletteListeners.delete(listener);
}

export function getBackground(): { image: string | null; strength: number } {
  const image = read(BG_KEY);
  return { image: image && image.startsWith('data:image/') ? image : null, strength: clampStrength(read(BG_STRENGTH_KEY) ?? 14) };
}

export function applyBackground(root: HTMLElement = document.documentElement): void {
  const { image, strength } = getBackground();
  if (image) {
    root.dataset['bg'] = '';
    root.style.setProperty('--bg-image', `url("${image}")`);
    root.style.setProperty('--bg-strength', String(strength / 100));
  } else {
    delete root.dataset['bg'];
    root.style.removeProperty('--bg-image');
  }
}

export function setBackgroundStrength(n: number): void {
  try { localStorage.setItem(BG_STRENGTH_KEY, String(clampStrength(n))); } catch { /* ignore */ }
  applyBackground();
}

export function clearBackground(): void {
  try { localStorage.removeItem(BG_KEY); } catch { /* ignore */ }
  applyBackground();
}

/** Shrinks a picked image to at most 1920px wide and stores it. Returns an error message, or null. */
export async function setBackgroundFile(file: File): Promise<string | null> {
  if (!file.type.startsWith('image/')) return 'Pick an image file.';
  if (file.size > 25 * 1024 * 1024) return 'That image is larger than 25 MB.';
  const bmp = await createImageBitmap(file).catch(() => null);
  if (!bmp) return 'That image could not be read.';
  const scale = Math.min(1, 1920 / bmp.width);
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  c.getContext('2d')?.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  const url = c.toDataURL('image/jpeg', 0.82);
  try {
    localStorage.setItem(BG_KEY, url);
  } catch {
    return 'That image is too large to keep. Try a smaller one.';
  }
  applyBackground();
  return null;
}

// See-through window: the main process switches the native material (Windows 11 acrylic, macOS vibrancy) and the
// page lets it show by making its surfaces partly transparent.
export const TRANSLUCENT_KEY = 'orbyte:translucent';
export const getTranslucent = (): boolean => read(TRANSLUCENT_KEY) === '1';
export async function applyTranslucent(on: boolean = getTranslucent()): Promise<boolean> {
  const r = await window.orbyte.app.setTranslucent({ on }).catch(() => null);
  const applied = !!(r && r.ok && r.data.applied);
  if (on && applied) document.documentElement.dataset['translucent'] = '';
  else delete document.documentElement.dataset['translucent'];
  return applied || !on;
}
export async function setTranslucent(on: boolean): Promise<boolean> {
  try { localStorage.setItem(TRANSLUCENT_KEY, on ? '1' : '0'); } catch { /* ignore */ }
  return applyTranslucent(on);
}
