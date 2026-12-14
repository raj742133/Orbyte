// Where each pointer target lives on screen. Elements opt in with data-point="<id>" (and data-task="<chat id>" for a chat's
// sidebar row or status chip); each id lists fallbacks, so "skills-tab" points at More (⋯) when Skills is folded into it.
// Only the fixed ids from shared/schemas/point.ts (plus "session:<chat id>" for the command bar's own answers) resolve;
// nothing here builds a selector from model text. The overlay that draws the ring is Pointer.tsx.
import { POINT_TARGETS, type PointRequest, type PointTarget } from '../../shared/schemas/point';

export type { PointRequest };
export const POINT_EVENT = 'orbyte:point';
/** How long the ring stays up. */
export const POINT_MS = 3000;

const sel = (id: string) => `[data-point="${id}"]`;
/** Selectors per id, most specific first. Every id in POINT_TARGETS has an entry (unit-tested). */
export const POINT_SELECTORS: Record<PointTarget, readonly string[]> = {
  'board-tab': [sel('board-tab')],
  'browser-tab': [sel('browser-tab')],
  'notes-tab': [sel('notes-tab')],
  'code-tab': [sel('code-tab')],
  'changes-tab': [sel('changes-tab'), sel('more-views')],
  'source-control': [sel('source-control'), sel('changes-tab'), sel('more-views')],
  'terminal-button': [sel('terminal-button'), sel('code-tab')],
  assistant: [sel('assistant'), sel('composer')],
  'skills-tab': [sel('skills-tab'), sel('more-views')],
  'missions-tab': [sel('missions-tab'), sel('more-views')],
  'help-tab': [sel('help-tab'), sel('more-views')],
  'more-views': [sel('more-views')],
  'settings-button': [sel('settings-button')],
  'layout-toggle': [sel('layout-toggle')],
  'status-line': [sel('status-line')],
  sidebar: [sel('sidebar')],
  composer: [sel('composer')],
  'menu-bar': [sel('menu-bar')],
  'project-tabs': [sel('project-tabs'), sel('sidebar')],
};

export const isPointTarget = (id: string): id is PointTarget => Object.hasOwn(POINT_TARGETS, id);
const TASK_ID = /^[A-Za-z0-9_-]{1,80}$/;

/** The selectors to try for a request, in order. Unknown ids give none. */
export function selectorsFor(target: string): readonly string[] {
  if (target.startsWith('session:')) {
    const id = target.slice('session:'.length);
    if (!TASK_ID.test(id)) return [];
    return [`[data-point="session-row"][data-task="${id}"]`, `[data-point="status-chip"][data-task="${id}"]`, sel('status-line')];
  }
  return isPointTarget(target) ? POINT_SELECTORS[target] : [];
}

/** On screen: laid out with a size (hidden projects, closed menus and display:none give no box). */
export function isShown(el: Element): boolean {
  if (el.getClientRects().length === 0) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

/** The first visible element for a target, trying each fallback selector in turn. */
export function resolveTarget(target: string, root: ParentNode = document, shown: (el: Element) => boolean = isShown): Element | null {
  for (const s of selectorsFor(target)) {
    for (const el of root.querySelectorAll(s)) if (shown(el)) return el;
  }
  return null;
}

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}
export type Side = 'left' | 'right' | 'top' | 'bottom';

/**
 * Where the arrow goes: on the side of the target with the most room, pointing at it. Returns the arrow's tip point (just
 * outside the ring) and the direction it comes from. Pure, so the placement is unit-tested.
 */
export function arrowPlacement(box: Box, view: { width: number; height: number }, gap = 10): { side: Side; tipX: number; tipY: number } {
  const room: Record<Side, number> = { left: box.left, right: view.width - (box.left + box.width), top: box.top, bottom: view.height - (box.top + box.height) };
  // A control in a bar along the top or bottom (title bar, dock, status line) sits between neighbours left and right, so
  // the arrow comes from above or below; one in a side rail gets it from the open side; anything else from the right.
  const vertical: Side = room.top >= room.bottom ? 'top' : 'bottom';
  const horizontal: Side = room.right >= room.left ? 'right' : 'left';
  const side: Side =
    Math.min(room.top, room.bottom) < 160 && room[vertical] >= 120 ? vertical : Math.min(room.left, room.right) < 160 && room[horizontal] >= 120 ? horizontal : room.right >= 120 ? 'right' : [horizontal, vertical].reduce((a, b) => (room[b] > room[a] ? b : a));
  const cx = box.left + box.width / 2;
  const cy = box.top + box.height / 2;
  if (side === 'right') return { side, tipX: box.left + box.width + gap, tipY: cy };
  if (side === 'left') return { side, tipX: box.left - gap, tipY: cy };
  if (side === 'bottom') return { side, tipX: cx, tipY: box.top + box.height + gap };
  return { side, tipX: cx, tipY: box.top - gap };
}

/** True when two boxes share any area (touching edges do not count). */
export const boxesOverlap = (a: Box, b: Box): boolean => a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;

/**
 * The parts the pointer draws (ring, arrow, label) are marked data-pointer-part; the layer also carries data-pointer-box,
 * which changes whenever the ring moves, so a MutationObserver watching that attribute sees every move.
 */
export const POINTER_PART = '.pointer-layer [data-pointer-part]';
export const POINTER_BOX_ATTR = 'data-pointer-box';

/**
 * Whether the on-screen pointer currently draws over `area`. The Browser tab's pages are native views painted above the
 * whole renderer, so BrowserPanel hides the view while this is true (the same way it steps aside for menus and dialogs)
 * and shows it again when the ~3 s ring is gone.
 */
export function pointerCovers(area: Box, root: ParentNode = document): boolean {
  if (area.width <= 0 || area.height <= 0) return false;
  for (const el of root.querySelectorAll(POINTER_PART)) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && boxesOverlap(area, { left: r.left, top: r.top, width: r.width, height: r.height })) return true;
  }
  return false;
}

/** Ask the overlay to point at something (the command bar's answers use this). */
export function pointAt(req: PointRequest): void {
  window.dispatchEvent(new CustomEvent<PointRequest>(POINT_EVENT, { detail: req }));
}
