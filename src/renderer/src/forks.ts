// Forked chats shown under their parent. tasks:fork returns the new chat; the link fork → parent is kept here (by chat id,
// in localStorage) when Orbyte makes the fork. Forks made before that, or elsewhere, are matched by the title main gives
// every fork ("Fork of <parent title>") as long as it was not renamed. No main-process storage change is needed.
export const FORKS_KEY = 'orbyte:chat-forks';
const FORK_PREFIX = 'Fork of ';

export interface ForkChat {
  id: string;
  title?: string | undefined;
  parentTaskId?: string | undefined;
  createdAt: number;
}

export function loadForkLinks(storage: Pick<Storage, 'getItem'> = localStorage): Record<string, string> {
  try {
    const v = JSON.parse(storage.getItem(FORKS_KEY) ?? '{}') as Record<string, unknown>;
    return Object.fromEntries(Object.entries(v).filter(([k, p]) => typeof p === 'string' && p !== k)) as Record<string, string>;
  } catch {
    return {};
  }
}

export function saveForkLink(forkId: string, parentId: string, storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage): void {
  try {
    const cur = loadForkLinks(storage);
    cur[forkId] = parentId;
    // Keep the newest 500 links.
    storage.setItem(FORKS_KEY, JSON.stringify(Object.fromEntries(Object.entries(cur).slice(-500))));
  } catch {
    /* a convenience */
  }
}

/** Pure: each chat's parent among `chats` (stored link, then the task's own parentTaskId, then the fork title), or none. */
export function parentsOf<T extends ForkChat>(chats: readonly T[], links: Record<string, string>): Map<string, T> {
  const byId = new Map(chats.map((c) => [c.id, c]));
  const out = new Map<string, T>();
  for (const c of chats) {
    let p: T | undefined;
    const linked = links[c.id] ?? c.parentTaskId;
    if (linked) p = byId.get(linked);
    if (!p && c.title?.startsWith(FORK_PREFIX)) {
      const want = c.title.slice(FORK_PREFIX.length);
      // The closest earlier chat with that title (titles are capped at 120 characters, so compare the prefix).
      p = chats.filter((x) => x.id !== c.id && x.createdAt <= c.createdAt && x.title && (x.title === want || x.title.startsWith(want))).sort((a, b) => b.createdAt - a.createdAt)[0];
    }
    if (p && p.id !== c.id) out.set(c.id, p);
  }
  // Break any cycle (a link pointing into its own descendants): drop the link of the chat that closes it.
  for (const id of [...out.keys()]) {
    const seen = new Set([id]);
    let cur = out.get(id);
    while (cur) {
      if (seen.has(cur.id)) {
        out.delete(id);
        break;
      }
      seen.add(cur.id);
      cur = out.get(cur.id);
    }
  }
  return out;
}

// Side chats ("Ask in side chat"): forks marked as side questions. Kept by id here (and recognised by the title main
// gives them, "Side chat: <parent title>"), hidden from the main chat lists, shown nested in history.
export const SIDE_KEY = 'orbyte:side-chats';
const SIDE_PREFIX = 'Side chat: ';

export function loadSideChats(storage: Pick<Storage, 'getItem'> = localStorage): Record<string, string> {
  try {
    const v = JSON.parse(storage.getItem(SIDE_KEY) ?? '{}') as Record<string, unknown>;
    return Object.fromEntries(Object.entries(v).filter(([k, p]) => typeof p === 'string' && p !== k)) as Record<string, string>;
  } catch {
    return {};
  }
}

export function saveSideChat(sideId: string, parentId: string, storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage): void {
  try {
    const cur = loadSideChats(storage);
    cur[sideId] = parentId;
    storage.setItem(SIDE_KEY, JSON.stringify(Object.fromEntries(Object.entries(cur).slice(-500))));
  } catch {
    /* a convenience */
  }
  saveForkLink(sideId, parentId, storage);
}

/** True for a side chat (stored mark, or the title main gives every side chat as long as it was not renamed). */
export function isSideChat(chat: Pick<ForkChat, 'id' | 'title'>, sides: Record<string, string>): boolean {
  return Object.hasOwn(sides, chat.id) || !!chat.title?.startsWith(SIDE_PREFIX);
}

/** The main chat list: side chats left out (they stay in history). */
export function withoutSideChats<T extends Pick<ForkChat, 'id' | 'title'>>(chats: readonly T[], sides: Record<string, string>): T[] {
  return chats.filter((c) => !isSideChat(c, sides));
}

export interface ForkRow<T> {
  chat: T;
  depth: number;
  parent: T | null;
  /** Direct forks of this chat in the list. */
  forks: number;
}

/**
 * Pure: the list in its given order with every fork moved directly under its parent (depth-first, forks in list order).
 * A fork whose parent is not in the list (filtered out, deleted) stays where it is, at depth 0.
 */
export function forkRows<T extends ForkChat>(chats: readonly T[], links: Record<string, string>): ForkRow<T>[] {
  const parent = parentsOf(chats, links);
  const kids = new Map<string, T[]>();
  for (const c of chats) {
    const p = parent.get(c.id);
    if (p) kids.set(p.id, [...(kids.get(p.id) ?? []), c]);
  }
  const rows: ForkRow<T>[] = [];
  const walk = (c: T, depth: number) => {
    rows.push({ chat: c, depth, parent: parent.get(c.id) ?? null, forks: kids.get(c.id)?.length ?? 0 });
    for (const k of kids.get(c.id) ?? []) walk(k, Math.min(depth + 1, 4));
  };
  for (const c of chats) if (!parent.has(c.id)) walk(c, 0);
  return rows;
}
