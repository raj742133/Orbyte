// Design: Orbyte is the only look (light, dark or system). The old Mono / Slate / Aurora designs were removed
// (see docs/CHANGELOG-DECISIONS.md, 2026-12-09); the key stays "bento" and is still exposed as data-design on the root,
// so CSS written against [data-design='bento'] keeps applying. A stored value from an older build is migrated on load.
export const DESIGNS = ['bento'] as const;
export type Design = (typeof DESIGNS)[number];
export const DESIGN_LABELS: Record<Design, string> = { bento: 'Orbyte' };
export const DEFAULT_DESIGN: Design = 'bento';
/** A design key from its key or its shown name ("orbyte"), case-insensitive. */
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

/** Any stored design (warp, drift, glass, the old glass switch) becomes Orbyte, and the store is rewritten once. */
function load(): Design {
  try {
    const v = localStorage.getItem(DESIGN_KEY);
    if (v !== DEFAULT_DESIGN) localStorage.setItem(DESIGN_KEY, DEFAULT_DESIGN);
    localStorage.removeItem(LEGACY_GLASS_KEY);
  } catch {
    /* a blocked store: nothing to migrate */
  }
  return DEFAULT_DESIGN;
}

export function getDesign(): Design {
  current ??= load();
  return current;
}

export function applyDesign(d: Design = getDesign(), root: HTMLElement = document.documentElement): void {
  root.dataset['design'] = isDesign(d) ? d : DEFAULT_DESIGN;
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

/** The IDE layout reads like VS Code: Explorer on the left, Assistant on the right, so nothing is mirrored. */
export const mirrorsSides = (_d: Design): boolean => false;

export function subscribeDesign(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}
