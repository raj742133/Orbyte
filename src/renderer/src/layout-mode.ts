// Layout mode: the normal IDE layout (one full-page view at a time besides the workspace) or the chat layout
// (the Assistant in the middle with a docked side pane: Draw, Browser, Notes, Changes or Skills). A pure UI preference kept in localStorage.
export type LayoutMode = 'ide' | 'chat';
// 'code' shows the Explorer and Editor side by side in the pane; 'help' is the in-app guide.
export const SIDE_AREAS = ['code', 'draw', 'browser', 'notes', 'session', 'skills', 'extensions', 'missions', 'help'] as const;
export type SideArea = (typeof SIDE_AREAS)[number];
export const isSideArea = (a: string): a is SideArea => (SIDE_AREAS as readonly string[]).includes(a);

export const MODE_KEY = 'orbyte:layout-mode';
/** Fired by the View menu; the active project's shell toggles. */
export const TOGGLE_LAYOUT_EVENT = 'orbyte:toggle-layout';
/** Fired by the View menu; the active project's shell shows or hides its terminal (also Ctrl+`). */
export const TOGGLE_TERMINAL_EVENT = 'orbyte:toggle-terminal';

export interface ModePrefs {
  layout: LayoutMode;
  side: SideArea;
}
const DEFAULTS: ModePrefs = { layout: 'ide', side: 'draw' };

export function loadModePrefs(storage: Pick<Storage, 'getItem'> = localStorage): ModePrefs {
  try {
    const raw = JSON.parse(storage.getItem(MODE_KEY) ?? '{}') as Record<string, unknown>;
    return {
      layout: raw['layout'] === 'chat' ? 'chat' : 'ide',
      side: typeof raw['side'] === 'string' && isSideArea(raw['side']) ? raw['side'] : DEFAULTS.side,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveModePrefs(p: ModePrefs, storage: Pick<Storage, 'setItem'> = localStorage): void {
  try {
    storage.setItem(MODE_KEY, JSON.stringify(p));
  } catch {
    /* a convenience; ignore a full or blocked store */
  }
}

// One shared copy for the whole window: every project's shell, the Chat sidebar and the bottom project strip all read it,
// so flipping the layout in one project flips it everywhere (it used to be per project, which left the other projects behind).
type Listener = () => void;
let current: ModePrefs | null = null;
const listeners = new Set<Listener>();

export function getModePrefs(): ModePrefs {
  current ??= loadModePrefs();
  return current;
}

export function setModePrefs(p: ModePrefs): void {
  const cur = getModePrefs();
  if (cur.layout === p.layout && cur.side === p.side) return;
  current = { ...p };
  saveModePrefs(current);
  listeners.forEach((l) => l());
}

export function subscribeModePrefs(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** Test hook: forget the cached value so the next read loads from storage again. */
export function resetModePrefsForTest(): void {
  current = null;
  listeners.clear();
}
