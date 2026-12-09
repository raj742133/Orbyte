// Chat sidebar arrangement: named, coloured project groups, the order of projects and of chats (drag to reorder), and
// chats closed with Ctrl+W (kept, reopened from Ctrl+Y). Labels and order only; nothing here touches files or chats.
// Projects are keyed by folder name (project ids change between runs); chats by task id.
export interface SideGroup {
  id: string;
  name: string;
  color?: string;
  folded?: boolean;
}
export interface SideLayout {
  groups: SideGroup[];
  /** Folder name → group id. */
  groupOf: Record<string, string>;
  /** Folder names in the order the user dragged them (unknown folders go last). */
  order: string[];
  /** Folder name → task ids in the user's order (unknown chats go first, newest first as listed). */
  chatOrder: Record<string, string[]>;
  /** Task ids closed with Ctrl+W: hidden from the sidebar, listed in Past chats. */
  closed: string[];
}

export const EMPTY_LAYOUT: SideLayout = { groups: [], groupOf: {}, order: [], chatOrder: {}, closed: [] };
const KEY = 'orbyte:sidebar-layout';
const MAX = 500;

export function sanitize(v: unknown): SideLayout {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const strs = (a: unknown) => (Array.isArray(a) ? a.filter((x): x is string => typeof x === 'string').slice(0, MAX) : []);
  const groups = (Array.isArray(o['groups']) ? o['groups'] : [])
    .filter((g): g is SideGroup => !!g && typeof g === 'object' && typeof (g as SideGroup).id === 'string' && typeof (g as SideGroup).name === 'string')
    .slice(0, 50)
    .map((g) => ({ id: g.id, name: g.name.slice(0, 60), ...(typeof g.color === 'string' ? { color: g.color } : {}), ...(g.folded ? { folded: true } : {}) }));
  const ids = new Set(groups.map((g) => g.id));
  const groupOf = Object.fromEntries(Object.entries((o['groupOf'] ?? {}) as Record<string, unknown>).filter(([, g]) => typeof g === 'string' && ids.has(g))) as Record<string, string>;
  const chatOrder = Object.fromEntries(Object.entries((o['chatOrder'] ?? {}) as Record<string, unknown>).map(([k, a]) => [k, strs(a)])) as Record<string, string[]>;
  return { groups, groupOf, order: strs(o['order']), chatOrder, closed: strs(o['closed']) };
}

/** Moves `id` so it sits just before `before` (or at the end when before is null). Missing ids are added. */
export function moveBefore(list: readonly string[], id: string, before: string | null): string[] {
  const out = list.filter((x) => x !== id);
  const at = before === null ? -1 : out.indexOf(before);
  out.splice(at < 0 ? out.length : at, 0, id);
  return out;
}

/** Sorts items by a saved order; items the order does not know keep their relative order and come first. */
export function byOrder<T>(items: readonly T[], key: (t: T) => string, order: readonly string[]): T[] {
  const pos = new Map(order.map((k, i) => [k, i]));
  const known = items.filter((t) => pos.has(key(t))).sort((a, b) => pos.get(key(a))! - pos.get(key(b))!);
  return [...items.filter((t) => !pos.has(key(t))), ...known];
}

/** Ungrouped folders first (in order), then each group in order with its folders. */
export function sections<T>(folders: readonly T[], nameOf: (t: T) => string, l: SideLayout): { group: SideGroup | null; items: T[] }[] {
  const pos = new Map(l.order.map((k, i) => [k, i]));
  const sorted = [...folders].sort((a, b) => (pos.get(nameOf(a)) ?? 1e9) - (pos.get(nameOf(b)) ?? 1e9));
  const out: { group: SideGroup | null; items: T[] }[] = [{ group: null, items: sorted.filter((f) => !l.groupOf[nameOf(f)]) }];
  for (const g of l.groups) out.push({ group: g, items: sorted.filter((f) => l.groupOf[nameOf(f)] === g.id) });
  return out;
}

let state: SideLayout = (() => {
  try {
    return sanitize(JSON.parse(localStorage.getItem(KEY) ?? '{}'));
  } catch {
    return EMPTY_LAYOUT;
  }
})();
const subs = new Set<() => void>();
export const getSideLayout = (): SideLayout => state;
export const subscribeSideLayout = (f: () => void): (() => void) => {
  subs.add(f);
  return () => subs.delete(f);
};
export function updateSideLayout(f: (l: SideLayout) => SideLayout): void {
  state = sanitize(f(state));
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
  } catch {
    /* storage can be blocked */
  }
  for (const s of subs) s();
}

export const closeChatKeep = (taskId: string): void => updateSideLayout((l) => ({ ...l, closed: [taskId, ...l.closed.filter((x) => x !== taskId)] }));
export const reopenChat = (taskId: string): void => updateSideLayout((l) => ({ ...l, closed: l.closed.filter((x) => x !== taskId) }));

export const CLOSE_CHAT_EVENT = 'orbyte:close-chat';
export const PAST_CHATS_EVENT = 'orbyte:past-chats';
