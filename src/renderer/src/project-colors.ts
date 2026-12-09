// Per-project colour (a label only), shared by the Agent layout's sidebar (ChatTree) and the IDE layout's project tabs.
// Kept in localStorage by folder name (project ids change between runs), limited to a fixed palette so a stored value can
// never inject arbitrary CSS. A project without its own colour shows its sidebar group's colour, if the group has one.
import { getSideLayout } from './sidebar-layout';

export const PROJECT_COLORS = ['#5b9cff', '#3ecf8e', '#f5a524', '#f05d6c', '#b07cff', '#2cc5d6', '#e879b9', '#8a94a6'] as const;
export const COLOR_KEY = 'orbyte:project-colors';
export type ProjectColors = Readonly<Record<string, string>>;

const isColor = (c: unknown): c is string => typeof c === 'string' && (PROJECT_COLORS as readonly string[]).includes(c);

/** Keeps only palette colours keyed by a non-empty folder name. */
export function sanitizeColors(v: unknown): ProjectColors {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k, c]) => k.length > 0 && k.length <= 260 && isColor(c)).slice(0, 500)) as ProjectColors;
}

export function loadColors(storage: Pick<Storage, 'getItem'> = localStorage): ProjectColors {
  try {
    return sanitizeColors(JSON.parse(storage.getItem(COLOR_KEY) ?? '{}'));
  } catch {
    return {};
  }
}

/** The map with `folder` set to `color`, or without it when color is null (or not in the palette). */
export function withColor(cur: ProjectColors, folder: string, color: string | null): ProjectColors {
  const next: Record<string, string> = { ...cur };
  if (color && isColor(color)) next[folder] = color;
  else delete next[folder];
  return next;
}

let state: ProjectColors = (() => {
  try {
    return loadColors();
  } catch {
    return {};
  }
})();
const subs = new Set<() => void>();
export const getProjectColors = (): ProjectColors => state;
export const subscribeProjectColors = (f: () => void): (() => void) => {
  subs.add(f);
  return () => subs.delete(f);
};

export function setProjectColor(folder: string, color: string | null, storage: Pick<Storage, 'setItem'> = localStorage): void {
  state = withColor(state, folder, color);
  try {
    storage.setItem(COLOR_KEY, JSON.stringify(state));
  } catch {
    /* storage can be blocked */
  }
  for (const s of subs) s();
}

/** The colour to show for a folder: its own, else its sidebar group's. */
export function colorOf(folder: string | null, colors: ProjectColors = state): string | undefined {
  if (!folder) return undefined;
  if (colors[folder]) return colors[folder];
  const l = getSideLayout();
  const g = l.groupOf[folder];
  const c = g ? l.groups.find((x) => x.id === g)?.color : undefined;
  return isColor(c) ? c : undefined;
}
