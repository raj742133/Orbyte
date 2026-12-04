// Renaming a project in the Chat sidebar is a display label kept in this browser profile (like Claude's own sidebar). The app
// never learns a folder's absolute path, so the label is keyed by the folder's name; the folder itself is not touched.
export const ALIASES_KEY = 'orbyte:project-names';
export type Aliases = Readonly<Record<string, string>>;

export function loadAliases(storage: Pick<Storage, 'getItem'> = localStorage): Aliases {
  try {
    const raw = JSON.parse(storage.getItem(ALIASES_KEY) ?? '{}') as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) if (typeof v === 'string' && v.trim()) out[k] = v.trim().slice(0, 60);
    return out;
  } catch {
    return {};
  }
}

/** Returns the new map; an empty name removes the label. */
export function withAlias(cur: Aliases, folder: string, name: string): Aliases {
  const next = { ...cur };
  const label = name.trim().slice(0, 60);
  if (label && label !== folder) next[folder] = label;
  else delete next[folder];
  return next;
}

export function saveAliases(a: Aliases, storage: Pick<Storage, 'setItem'> = localStorage): void {
  try {
    storage.setItem(ALIASES_KEY, JSON.stringify(a));
  } catch {
    /* a convenience; ignore a full or blocked store */
  }
}

export function projectLabel(p: { id: string; name: string | null }, index: number, aliases: Aliases): string {
  if (p.name && aliases[p.name]) return aliases[p.name]!;
  return p.name ?? (p.id === 'default' ? 'No folder open' : `Project ${index + 1}`);
}
