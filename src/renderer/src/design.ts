// Design theme: a pure UI preference that swaps the whole look (layout, shapes, type, icons) while the app's
// behaviour stays the same. Kept in localStorage and exposed as data-design on the root so CSS and the icon
// renderer can switch without touching the theme (dark/light) or accent settings.
// Bento is the default and leads the list; the keys stay as they were so saved preferences keep working.
export const DESIGNS = ['bento', 'warp', 'drift', 'glass'] as const;
export type Design = (typeof DESIGNS)[number];
export const DESIGN_LABELS: Record<Design, string> = { bento: 'Orbyte', warp: 'Mono', drift: 'Slate', glass: 'Aurora' };
export const DEFAULT_DESIGN: Design = 'bento';
/** A design key from its key or its shown name ("orbyte", "mono"), case-insensitive. */
export const designFromName = (s: string): Design | null => {
  const v = s.trim().toLowerCase();
  return (DESIGNS as readonly string[]).includes(v) ? (v as Design) : (DESIGNS.find((d) => DESIGN_LABELS[d].toLowerCase() === v) ?? null);
};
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
    return localStorage.getItem(LEGACY_GLASS_KEY) === '1' ? 'glass' : DEFAULT_DESIGN;
  } catch {
    return DEFAULT_DESIGN;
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
