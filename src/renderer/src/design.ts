// Design theme: a pure UI preference that swaps the whole look (layout, shapes, type, icons) while the app's
// behaviour stays the same. Kept in localStorage and exposed as data-design on the root so CSS and the icon
// renderer can switch without touching the theme (dark/light) or accent settings.
export const DESIGNS = ['warp', 'drift', 'glass', 'bento'] as const;
export type Design = (typeof DESIGNS)[number];
export const DESIGN_LABELS: Record<Design, string> = { warp: 'Warp', drift: 'Drift', glass: 'Glass', bento: 'Bento' };
export const DESIGN_KEY = 'orbyte:design';
const LEGACY_GLASS_KEY = 'orbyte:glass';

type Listener = () => void;
const listeners = new Set<Listener>();
let current: Design | null = null;

const isDesign = (v: unknown): v is Design => typeof v === 'string' && (DESIGNS as readonly string[]).includes(v);

function load(): Design {
  try {
    const v = localStorage.getItem(DESIGN_KEY);
    if (isDesign(v)) return v;
    // Earlier builds only had an on/off glass switch.
    return localStorage.getItem(LEGACY_GLASS_KEY) === '1' ? 'glass' : 'warp';
  } catch {
    return 'warp';
  }
}

export function getDesign(): Design {
  current ??= load();
  return current;
}

export function applyDesign(d: Design = getDesign(), root: HTMLElement = document.documentElement): void {
  root.dataset['design'] = d;
}

export function setDesign(d: Design): void {
  if (!isDesign(d) || getDesign() === d) return;
  current = d;
  try {
    localStorage.setItem(DESIGN_KEY, d);
  } catch {
    /* a convenience; ignore a full or blocked store */
  }
  applyDesign(d);
  listeners.forEach((l) => l());
}

/** Whether the design puts the Assistant on the left and the Explorer on the right. */
export const mirrorsSides = (d: Design): boolean => d === 'bento';

export function subscribeDesign(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}
