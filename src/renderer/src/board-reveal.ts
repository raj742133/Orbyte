// Live board drawing: the order and the per-frame look of elements an agent adds to a board, so the drawing is seen
// being made (shapes fade and scale in one after another, then their labels, then the arrows between them, each arrow
// only once both of its ends are on the board). Pure functions over plain element objects, kept apart from the large
// Excalidraw bundle so they are cheap to test. Nothing here changes the scene that is saved: the last frame is always the
// untouched final element list (see ExcalidrawEditor), and no frame is ever reported as an edit.

export interface RevealEl {
  id: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  opacity?: number;
  isDeleted?: boolean;
  containerId?: string | null;
  points?: readonly (readonly [number, number])[];
  startBinding?: { elementId?: string } | null;
  endBinding?: { elementId?: string } | null;
  versionNonce?: number;
}

const LINEAR = new Set(['arrow', 'line']);
/** Closed shapes that grow from their centre; anything else (images, frames, free drawing) only fades in. */
const SCALES = new Set(['rectangle', 'ellipse', 'diamond']);

export type RevealKind = 'shape' | 'text' | 'connector' | 'label';

/**
 * The order in which the new elements appear. `existing` are the ids already on screen (they are never animated).
 * Shapes first (document order), then text inside shapes and free text, then connectors, each only after the elements it
 * is bound to (an arrow between two new boxes waits for both), then each connector's own label right after it.
 */
export function revealOrder<T extends RevealEl>(elements: readonly T[], existing: ReadonlySet<string>): { id: string; kind: RevealKind }[] {
  const live = elements.filter((e) => !e.isDeleted);
  const byId = new Map(live.map((e) => [e.id, e]));
  const fresh = live.filter((e) => !existing.has(e.id));
  const shown = new Set(live.filter((e) => existing.has(e.id)).map((e) => e.id));
  const out: { id: string; kind: RevealKind }[] = [];
  const add = (e: T, kind: RevealKind) => {
    out.push({ id: e.id, kind });
    shown.add(e.id);
  };
  const container = (e: T) => (e.type === 'text' && e.containerId ? byId.get(e.containerId) : undefined);

  for (const e of fresh) if (e.type !== 'text' && !LINEAR.has(e.type)) add(e, 'shape');
  for (const e of fresh) if (e.type === 'text' && !LINEAR.has(container(e)?.type ?? '')) add(e, 'text');

  const labelsOf = (id: string) => fresh.filter((t) => t.type === 'text' && t.containerId === id);
  const ends = (e: T) => [e.startBinding?.elementId, e.endBinding?.elementId].filter((id): id is string => !!id && byId.has(id));
  let pending = fresh.filter((e) => LINEAR.has(e.type));
  const placeConnector = (e: T) => {
    add(e, 'connector');
    for (const t of labelsOf(e.id)) add(t, 'label');
  };
  // Passes until nothing more is ready; a cycle (arrows bound to each other) is placed in document order at the end.
  for (let progress = true; pending.length && progress; ) {
    progress = false;
    const next: T[] = [];
    for (const e of pending) {
      if (ends(e).every((id) => shown.has(id))) {
        placeConnector(e);
        progress = true;
      } else next.push(e);
    }
    pending = next;
  }
  for (const e of pending) placeConnector(e);
  return out;
}

export interface RevealTiming {
  /** Delay between the starts of two consecutive elements (ms). */
  stagger: number;
  /** How long one element takes to appear (ms). */
  duration: number;
}

/** Quick for a few elements, never longer than about two seconds of staggering for a big diagram. */
export function revealTiming(count: number): RevealTiming {
  const stagger = count <= 1 ? 0 : Math.round(Math.min(110, Math.max(28, 1800 / count)));
  return { stagger, duration: 340 };
}

export const revealLength = (count: number, t: RevealTiming = revealTiming(count)): number => (count ? (count - 1) * t.stagger + t.duration : 0);

const easeOut = (p: number) => 1 - (1 - p) ** 3;
const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

/** How one element looks part-way in (0 < p < 1). Returns a new object; the final element is never modified. */
function partial<T extends RevealEl>(e: T, kind: RevealKind, p: number): T {
  const k = easeOut(p);
  const opacity = e.opacity ?? 100;
  // A fresh versionNonce per frame: Excalidraw caches drawn shapes per element version.
  const nonce = Math.floor(Math.random() * 2 ** 31);
  if (kind === 'connector' && e.points?.length) {
    // The arrow is drawn from its start towards its end.
    return { ...e, versionNonce: nonce, opacity: opacity * clamp01(p * 4), width: e.width * k, height: e.height * k, points: e.points.map(([x, y]) => [x * k, y * k] as [number, number]) };
  }
  if (kind === 'shape' && SCALES.has(e.type)) {
    const s = 0.82 + 0.18 * k;
    const w = e.width * s;
    const h = e.height * s;
    return { ...e, versionNonce: nonce, opacity: opacity * k, x: e.x + (e.width - w) / 2, y: e.y + (e.height - h) / 2, width: w, height: h };
  }
  return { ...e, versionNonce: nonce, opacity: opacity * k };
}

/**
 * The scene at `elapsed` ms into the reveal: elements that were already there as they are, new elements that have not
 * started left out, those in progress partly drawn, finished ones as their final objects. Keeps the scene's z-order.
 * `done` is true once every new element is final; the caller then shows the untouched final list.
 */
export function revealFrame<T extends RevealEl>(elements: readonly T[], order: readonly { id: string; kind: RevealKind }[], elapsed: number, t: RevealTiming): { elements: T[]; done: boolean; shown: number } {
  const slot = new Map(order.map((o, i) => [o.id, { i, kind: o.kind }]));
  const out: T[] = [];
  let done = true;
  let shown = 0;
  for (const e of elements) {
    const s = slot.get(e.id);
    if (!s) {
      out.push(e);
      if (!e.isDeleted) shown++;
      continue;
    }
    const p = (elapsed - s.i * t.stagger) / Math.max(1, t.duration);
    if (p <= 0) {
      done = false;
      continue;
    }
    shown++;
    if (p >= 1) out.push(e);
    else {
      done = false;
      out.push(partial(e, s.kind, p));
    }
  }
  return { elements: out, done, shown };
}

/** Honours the system setting: with reduced motion the drawing appears at once. */
export const prefersReducedMotion = (): boolean => {
  try {
    const mm = (globalThis as { matchMedia?: (q: string) => { matches: boolean } }).matchMedia;
    return typeof mm === 'function' && mm('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
};

/**
 * Auto-fit after an agent drew (and on panel resize until the user moves the view): zoom and scroll so every element is
 * on screen with a margin. Uses Excalidraw 0.18.1's `scrollToContent(elements, { fitToViewport, viewportZoomFactor,
 * animate, duration, maxZoom })` (checked in node_modules/@excalidraw/excalidraw/dist/types/.../App.d.ts). Only the view
 * changes (appState scroll/zoom), never the elements, so the saved file is untouched. Reduced motion: no animation.
 */
// Leaves room at the top (and, as the drawing is centred, the bottom) for the editor's floating toolbar and its hint line,
// which take the same number of pixels however tall the board is.
const FIT_CHROME_PX = 104;
export const FIT_VIEWPORT_SHARE = 0.7;
export const fitShare = (height?: number): number =>
  height ? Math.min(0.8, Math.max(0.5, 1 - (2 * FIT_CHROME_PX) / height)) : FIT_VIEWPORT_SHARE;
export const FIT_MAX_ZOOM = 1.5;
export function fitOptions(reduced: boolean, height?: number): { fitToViewport: true; viewportZoomFactor: number; animate: boolean; duration: number; maxZoom: number } {
  return { fitToViewport: true, viewportZoomFactor: fitShare(height), animate: !reduced, duration: 400, maxZoom: FIT_MAX_ZOOM };
}
type FitApi<E> = { getSceneElements: () => readonly E[]; scrollToContent: (target: readonly E[], opts: ReturnType<typeof fitOptions>) => void; getAppState?: () => { height: number } };
/** Fits the board's visible elements in view. False (and nothing called) for an empty board. */
export function fitBoard<E extends { isDeleted?: boolean }>(api: FitApi<E>, reduced: boolean = prefersReducedMotion()): boolean {
  const els = api.getSceneElements().filter((e) => !e.isDeleted);
  if (!els.length) return false;
  api.scrollToContent(els, fitOptions(reduced, api.getAppState?.().height));
  return true;
}

// Which board an agent just drew on, per project: App opens the Board view, and the Board panel (mounted lazily, maybe
// only now) reveals that drawing instead of showing it all at once. Consumed once.
// Only fresh requests count: one left behind (the panel was already open and handled the change itself) expires.
const pending = new Map<string, { path: string; at: number }>();
const PENDING_TTL = 10_000;
export const setPendingReveal = (projectId: string, path: string, now = Date.now()): void => void pending.set(projectId, { path, at: now });
/** The board path to reveal for this project (and forgets it); with `path`, only when it is that board. */
export const takePendingReveal = (projectId: string, path?: string, now = Date.now()): string | null => {
  const p = pending.get(projectId);
  if (!p) return null;
  if (now - p.at > PENDING_TTL) {
    pending.delete(projectId);
    return null;
  }
  if (path !== undefined && p.path !== path) return null;
  pending.delete(projectId);
  return p.path;
};
