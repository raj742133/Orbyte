// The order Ctrl+1..9 and Ctrl+Tab follow: what the user sees. In the Chat layout that is the sidebar (folders only, in
// the user's dragged order, ungrouped first, then each group); in the IDE layout it is the project tab strip.
import { sections, type SideLayout } from './sidebar-layout';

export interface OrderProject {
  id: string;
  name: string | null;
}

export function projectOrder(list: readonly OrderProject[], layout: 'ide' | 'chat', side: SideLayout): string[] {
  if (layout === 'ide') return list.map((p) => p.id);
  const folders = list.filter((p) => p.name !== null);
  if (!folders.length) return list.slice(0, 1).map((p) => p.id);
  return sections(folders, (p) => p.name ?? '', side).flatMap((s) => s.items.map((p) => p.id));
}

/** The project `dir` steps away from `current` (wrapping), or null when there is nowhere to go. */
export function stepProject(order: readonly string[], current: string, dir: 1 | -1): string | null {
  if (order.length < 2) return null;
  const at = order.indexOf(current);
  return order[((at < 0 ? (dir > 0 ? -1 : 0) : at) + dir + order.length) % order.length] ?? null;
}
