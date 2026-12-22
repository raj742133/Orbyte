import { type CSSProperties, type FocusEvent, type KeyboardEvent, type PointerEvent, type ReactNode, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useApi, useIsActive, useProjectId } from './project-api';
import { setPendingReveal } from './board-reveal';
import { SIGN_IN_EVENT } from './AssistantPane';
import { Icon, type IconName } from './icons';
import { VOICE_BUTTON_EVENT } from './voice-hold';
import { getDesign, mirrorsSides, subscribeDesign } from './design';
import { GO_PANE_EVENT } from './app-shortcuts';
import { OPEN_SETTINGS_EVENT, TOGGLE_SIDE_EVENT } from './CommandPalette';
import { UpdateBadge } from './update-badge';
import { type LayoutMode, type SideArea, TOGGLE_LAYOUT_EVENT, TOGGLE_TERMINAL_EVENT, isSideArea, getModePrefs, setModePrefs, subscribeModePrefs } from './layout-mode';
import { SETTINGS_PANEL_ID, SettingsPanel } from './SettingsPanel';
import type { AppStore } from './store';
import { applyAppearance } from './theme';
import { StatusLine } from './StatusLine';

const PANELS = [
  { name: 'Explorer', area: 'explorer', icon: 'folder', hint: 'No folder open.' },
  { name: 'Source Control', area: 'scm', icon: 'gitBranch', hint: 'Open a folder to use Git.' },
  { name: 'Editor', area: 'editor', icon: 'fileCode', hint: 'Open a file to start editing.' },
  { name: 'Assistant', area: 'assistant', icon: 'bot', hint: 'No provider connected.' },
  { name: 'Terminal', area: 'terminal', icon: 'terminal', hint: 'No terminal running.' },
  { name: 'Changes', area: 'session', icon: 'layers', hint: 'Nothing to show yet.' },
  { name: 'Skills', area: 'skills', icon: 'puzzle', hint: 'No skills installed.' },
  { name: 'Extensions', area: 'extensions', icon: 'extensions', hint: 'Loading extensions…' },
  { name: 'Notes', area: 'notes', icon: 'fileText', hint: 'Open a folder to keep notes.' },
  { name: 'Board', area: 'draw', icon: 'board', hint: 'Open a folder to keep boards.' },
  { name: 'Browser', area: 'browser', icon: 'globe', hint: 'Browse the web.' },
  { name: 'Missions', area: 'missions', icon: 'rocket', hint: 'Open a folder to plan missions.' },
  { name: 'Help', area: 'help', icon: 'help', hint: 'Loading the guide…' },
] as const;
// The Chat layout's Code side tab is not a region of its own: it shows the Explorer and Editor regions in the side pane.
const CODE_TAB = { name: 'Code', icon: 'code' } as const;
// In the Agent layout the Changes pane also holds Source control (a Git tab), so its tab says so.
const CHANGES_TAB = { name: 'Changes & Git', icon: 'layers' } as const;
const sideMeta = (a: SideArea): { name: string; icon: IconName } => (a === 'code' ? CODE_TAB : a === 'session' ? CHANGES_TAB : PANELS.find((x) => x.area === a)!);
type ChangesTab = 'changes' | 'git';
const CODE_TREE_KEY = 'orbyte:code-tree';

type Area = (typeof PANELS)[number]['area'];
// IDE dock (Alt+1..8 follows it): the eight views used every day. Code is the Explorer (the editor is always beside it,
// so it has no button of its own); Find in files is the search button in the Explorer (and Ctrl+Shift+F). Everything
// else is in the More menu (and the View menu and the command bar); while one of those shows, its own button joins the dock.
type RailItem = { key: string; name: string; icon: IconName; area: Area };
const panelItem = (a: Area, name?: string): RailItem => {
  const p = PANELS.find((x) => x.area === a)!;
  return { key: a, name: name ?? p.name, icon: p.icon, area: a };
};
const RAIL: RailItem[] = [
  { ...panelItem('explorer', 'Code'), icon: 'code' },
  panelItem('assistant'),
  panelItem('terminal'),
  panelItem('draw'),
  panelItem('browser'),
  panelItem('notes'),
  panelItem('extensions'),
  panelItem('missions'),
];
// Source Control and Changes live here (also in the View menu and the command bar).
const MORE: RailItem[] = [panelItem('scm'), panelItem('session'), panelItem('skills'), { ...panelItem('editor'), name: 'Editor' }, panelItem('help')];
// Agent layout top bar: the everyday side panes as tabs; the rest under More (also in the View menu and command bar).
const SIDE_MAIN: readonly SideArea[] = ['code', 'draw', 'browser', 'notes', 'extensions'];
const SIDE_MORE: readonly SideArea[] = ['session', 'skills', 'missions', 'help'];
// Pointer targets (point-registry.ts): which data-point id each dock button and side tab carries.
const POINT_OF: Partial<Record<string, string>> = {
  explorer: 'code-tab', code: 'code-tab', scm: 'source-control', assistant: 'assistant', terminal: 'terminal-button', draw: 'board-tab',
  browser: 'browser-tab', notes: 'notes-tab', session: 'changes-tab', skills: 'skills-tab', extensions: 'extensions-tab', missions: 'missions-tab', help: 'help-tab',
};
export type PanelSlots = Partial<Record<Area, ReactNode>>;
type View = 'workspace' | 'assistant' | 'session' | 'skills' | 'extensions' | 'notes' | 'draw' | 'browser' | 'missions' | 'help';
const FULL_VIEWS: readonly string[] = ['assistant', 'session', 'skills', 'extensions', 'notes', 'draw', 'browser', 'missions', 'help'];
const viewOf = (a: Area): View => (FULL_VIEWS.includes(a) ? (a as View) : 'workspace');
// Panels that are only mounted once opened (large bundles, web views, polling).
const LAZY: readonly Area[] = ['notes', 'draw', 'browser', 'missions', 'help'];

// IDE workspace panels: which side panel shows (Explorer or Source Control) and whether the terminal is open.
// A UI preference shared by every project; the terminal starts collapsed until it is used.
type SidePanel = 'explorer' | 'scm';
interface PanelPrefs {
  side: SidePanel;
  term: boolean;
  /** IDE layout: the Explorer (left) and the Assistant (right) can each be hidden from the title bar. */
  explorer: boolean;
  assist: boolean;
}
const PANELS_KEY = 'orbyte:panels';
function loadPanelPrefs(): PanelPrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(PANELS_KEY) ?? '{}') as Record<string, unknown>;
    return { side: raw['side'] === 'scm' ? 'scm' : 'explorer', term: raw['term'] === true, explorer: raw['explorer'] !== false, assist: raw['assist'] !== false };
  } catch {
    return { side: 'explorer', term: false, explorer: true, assist: true };
  }
}
function savePanelPrefs(p: PanelPrefs): void {
  try {
    localStorage.setItem(PANELS_KEY, JSON.stringify(p));
  } catch {
    /* a convenience; ignore a full or blocked store */
  }
}

// Draggable dividers. Each one owns a CSS size variable on the workbench; defaults stay in tokens.css.
const SPLITS = [
  { key: 'sidebar', cssVar: '--sidebar-width', area: 'explorer', axis: 'x', sign: 1, min: 180, max: 520, label: 'Resize Explorer' },
  { key: 'dock', cssVar: '--dock-width', area: 'assistant', axis: 'x', sign: -1, min: 300, max: 720, label: 'Resize Assistant' },
  { key: 'bottom', cssVar: '--bottom-panel-height', area: 'terminal', axis: 'y', sign: -1, min: 120, max: 640, label: 'Resize Terminal' },
  // Chat layout: the docked side pane. `area` is a placeholder; the pane shown at the moment is measured instead.
  { key: 'side', cssVar: '--side-width', area: 'draw', axis: 'x', sign: -1, min: 320, max: 1200, label: 'Resize side pane' },
] as const;
type Split = (typeof SPLITS)[number];
type Sizes = Partial<Record<Split['key'], number>>;
const LAYOUT_KEY = 'orbyte:layout';
const clamp = (s: Split, n: number) => Math.round(Math.min(s.max, Math.max(s.min, n)));
function loadSizes(): Sizes {
  try {
    const raw = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? '{}') as Record<string, unknown>;
    const out: Sizes = {};
    for (const s of SPLITS) if (typeof raw[s.key] === 'number') out[s.key] = clamp(s, raw[s.key] as number);
    return out;
  } catch {
    return {};
  }
}

interface Props {
  useStore: AppStore;
  slots?: PanelSlots;
  /** Centre of the title bar (workspace name). */
  title?: ReactNode;
  /** File / Edit / View menu bar next to the brand; receives the pane switcher. */
  menu?: (goTo: (area: Area) => void) => ReactNode;
  /** Project tabs (IDE layout), shown after the menu bar in the title bar. */
  tabs?: ReactNode;
  /** Extra status-bar items: before the version, and on the right. */
  statusStart?: ReactNode;
  statusEnd?: ReactNode;
}

export function App({ useStore, slots = {}, title, menu, tabs, statusStart, statusEnd }: Props) {
  const settings = useStore((s) => s.settings);
  const info = useStore((s) => s.info);
  const loaded = useStore((s) => s.loaded);
  const isActive = useIsActive();
  const projectId = useProjectId();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [active, setActive] = useState<Area>('editor');
  const [view, setView] = useState<View>('workspace');
  // A view opened from More gets a button in the dock for as long as it shows.
  const visitor = MORE.find((m) => m.area === active && m.area !== 'editor');
  // Notes, Draw, Browser and Missions are only mounted once opened, so projects that never use them pay nothing.
  const [seen, setSeen] = useState<ReadonlySet<Area>>(() => new Set());
  const prefs = useSyncExternalStore(subscribeModePrefs, getModePrefs);
  const [sideFull, setSideFull] = useState(false); // chat layout: the side pane takes the whole width
  const [sideOpen, setSideOpen] = useState(true); // chat layout: the side pane is shown (the top-right tabs open and close it)
  const [changesTab, setChangesTab] = useState<ChangesTab>('changes'); // Agent layout: Changes & Git pane shows Changes or Git
  const [moreOpen, setMoreOpen] = useState(false); // IDE rail: the More menu
  // IDE layout: the Board was opened by an agent drawing on it, so the Assistant stays docked beside it (focus stays in
  // the composer). Any navigation by the user ends it.
  const [boardLive, setBoardLive] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const [panelPrefs, setPanelPrefsState] = useState<PanelPrefs>(loadPanelPrefs);
  // Chat layout, Code side pane: the file tree beside the editor can be hidden (kept for every project).
  const [treeShown, setTreeShownState] = useState<boolean>(() => {
    try {
      return localStorage.getItem(CODE_TREE_KEY) !== 'hidden';
    } catch {
      return true;
    }
  });
  const setTreeShown = (v: boolean) => {
    setTreeShownState(v);
    try {
      localStorage.setItem(CODE_TREE_KEY, v ? 'shown' : 'hidden');
    } catch {
      /* a convenience */
    }
  };
  const sideTabsRef = useRef<HTMLDivElement>(null);
  const setPanelPrefs = (p: Partial<PanelPrefs>) =>
    setPanelPrefsState((cur) => {
      const next = { ...cur, ...p };
      if (next.side === cur.side && next.term === cur.term && next.explorer === cur.explorer && next.assist === cur.assist) return cur;
      savePanelPrefs(next);
      return next;
    });
  const { layout, side } = prefs;
  const markSeen = (a: Area | SideArea) => {
    if (a === 'code') return; // the Explorer and Editor are always mounted
    const area: Area = a;
    if (LAZY.includes(area)) setSeen((s) => (s.has(area) ? s : new Set([...s, area])));
  };
  // The layout is shared by every project (see layout-mode.ts); a flip made elsewhere is followed by the effect below.
  const seenLayout = useRef(layout);
  const applyLayout = (next: LayoutMode) => {
    setBoardLive(false);
    setSideFull(false);
    setSideOpen(true);
    if (next === 'chat') markSeen(side);
    setActive(next === 'chat' ? 'assistant' : view === 'workspace' ? 'editor' : view);
  };
  const setLayout = (next: LayoutMode) => {
    if (next === layout) return;
    seenLayout.current = next;
    setModePrefs({ layout: next, side });
    applyLayout(next);
  };
  useEffect(() => {
    if (seenLayout.current === layout) return;
    seenLayout.current = layout;
    applyLayout(layout);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a layout change made by another project should re-run this
  }, [layout]);
  const setSide = (area: SideArea) => {
    markSeen(area);
    setModePrefs({ layout, side: area });
    setSideOpen(true);
    setActive(area === 'code' ? 'editor' : area);
  };
  // A top-right tab: the pane that is showing closes, any other one opens.
  const toggleSide = (area: SideArea) => {
    if (side === area && sideOpen) {
      setSideOpen(false);
      setSideFull(false);
      setActive('assistant');
    } else setSide(area);
  };
  const goTo = (area: Area) => {
    setBoardLive(false);
    // Agent layout: every pane has an equivalent here, so nothing switches layouts. Source control is the Git tab of
    // Changes & Git; the Terminal opens under the editor in the Code pane.
    if (layout === 'chat' && (area === 'scm' || area === 'session')) {
      setChangesTab(area === 'scm' ? 'git' : 'changes');
      setSide('session');
      setActive(area);
      requestAnimationFrame(() => document.getElementById(`region-${area}`)?.focus());
      return;
    }
    if (layout === 'chat' && area === 'terminal') {
      setSide('code');
      setPanelPrefs({ term: true });
      setActive('terminal');
      requestAnimationFrame(() => document.getElementById('region-terminal')?.focus());
      return;
    }
    if (layout === 'chat' && (area === 'editor' || area === 'explorer')) {
      // The Chat layout shows the Explorer and Editor in its Code side pane instead of switching layouts.
      setSide('code');
      if (area === 'explorer') setTreeShown(true);
      requestAnimationFrame(() => document.getElementById(`region-${area}`)?.focus());
      return;
    }
    if (layout === 'chat' && (area === 'assistant' || isSideArea(area))) {
      // Both panes are already on screen: choose what the side pane shows and focus.
      if (isSideArea(area)) setSide(area);
      else setSideFull(false);
      setActive(area);
      requestAnimationFrame(() => document.getElementById(`region-${area}`)?.focus());
      return;
    }
    markSeen(area);
    if (area === 'explorer' || area === 'scm') setPanelPrefs({ side: area, explorer: true });
    if (area === 'assistant' && layout === 'ide') setPanelPrefs({ assist: true });
    if (area === 'terminal') setPanelPrefs({ term: true });
    setView(viewOf(area));
    setActive(area);
    // Focus after the view switch has rendered the region visible.
    requestAnimationFrame(() => document.getElementById(`region-${area}`)?.focus());
  };
  // Ctrl+` and the rail's Terminal button: open the terminal panel, or collapse it when it is already on screen.
  const toggleTerminal = () => {
    if (layout === 'chat' && sideOpen && side === 'code' && panelPrefs.term) {
      setPanelPrefs({ term: false });
      setActive('editor');
      requestAnimationFrame(() => document.getElementById('region-editor')?.focus());
    } else if (layout === 'ide' && view === 'workspace' && panelPrefs.term) {
      setPanelPrefs({ term: false });
      setActive('editor');
      requestAnimationFrame(() => document.getElementById('region-editor')?.focus());
    } else goTo('terminal');
  };
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [sizes, setSizes] = useState<Sizes>(loadSizes);
  const [dragging, setDragging] = useState<Split['key'] | null>(null);
  const drag = useRef<{ pos: number; size: number } | null>(null);
  const resize = (s: Split, n: number | undefined) =>
    setSizes((cur) => {
      const next = { ...cur };
      if (n == null) delete next[s.key];
      else next[s.key] = clamp(s, n);
      try {
        localStorage.setItem(LAYOUT_KEY, JSON.stringify(next));
      } catch {
        /* layout is a convenience; ignore a full or blocked store */
      }
      return next;
    });
  const measure = (s: Split) => {
    const r = (s.key === 'side' ? sideTabsRef.current : document.getElementById(`region-${s.area}`))?.getBoundingClientRect();
    return r ? (s.axis === 'x' ? r.width : r.height) : s.min;
  };
  // A design that swaps the Explorer and Assistant sides also swaps which way their splitters grow.
  const mirrored = mirrorsSides(useSyncExternalStore(subscribeDesign, getDesign));
  // The Chat layout keeps the Assistant on the left in every design, so the side pane's splitter is never mirrored.
  const signOf = (s: Split) => (mirrored && s.axis === 'x' && s.key !== 'side' ? -s.sign : s.sign);
  const onSplitDown = (s: Split) => (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { pos: s.axis === 'x' ? e.clientX : e.clientY, size: measure(s) };
    setDragging(s.key);
  };
  const onSplitMove = (s: Split) => (e: PointerEvent<HTMLDivElement>) => {
    if (!drag.current || dragging !== s.key) return;
    resize(s, drag.current.size + signOf(s) * ((s.axis === 'x' ? e.clientX : e.clientY) - drag.current.pos));
  };
  const onSplitUp = () => {
    drag.current = null;
    setDragging(null);
  };
  const onSplitKey = (s: Split) => (e: KeyboardEvent<HTMLDivElement>) => {
    const grow = s.axis === 'x' ? (signOf(s) > 0 ? 'ArrowRight' : 'ArrowLeft') : 'ArrowUp';
    const shrink = s.axis === 'x' ? (signOf(s) > 0 ? 'ArrowLeft' : 'ArrowRight') : 'ArrowDown';
    if (e.key !== grow && e.key !== shrink) return;
    e.preventDefault();
    resize(s, measure(s) + (e.key === grow ? 16 : -16));
  };
  const sizeStyle: Record<string, string> = {};
  for (const s of SPLITS) if (sizes[s.key] != null) sizeStyle[s.cssVar] = `${sizes[s.key]}px`;
  // A collapsed terminal gives its row back to the editor.
  if (!panelPrefs.term) sizeStyle['--bottom-panel-height'] = '0px';
  const closeSettings = useCallback(() => setSettingsOpen(false), []);
  useEffect(() => {
    if (!isActive) return;
    const open = () => setSettingsOpen(true);
    window.addEventListener(OPEN_SETTINGS_EVENT, open);
    return () => window.removeEventListener(OPEN_SETTINGS_EVENT, open);
  }, [isActive]);

  useEffect(() => applyAppearance(settings, document.documentElement), [settings]);
  // The Assistant's Sign in button: show the Terminal; the Terminal panel starts `agy` itself.
  useEffect(() => {
    const h = () => {
      if (isActive) goTo('terminal');
    };
    window.addEventListener(SIGN_IN_EVENT, h);
    return () => window.removeEventListener(SIGN_IN_EVENT, h);
  });
  useEffect(() => {
    performance.mark('orbyte:shell-rendered');
  }, []);
  // A layout restored as "chat" mounts its side pane straight away.
  useEffect(() => {
    if (layout === 'chat') markSeen(side);
  }, [layout, side]);
  // View menu entry and Ctrl+Alt+L flip between the two layouts (only the project on screen listens).
  useEffect(() => {
    if (!isActive) return;
    const flip = () => setLayout(layout === 'chat' ? 'ide' : 'chat');
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.ctrlKey && e.altKey && !e.shiftKey && e.key.toLowerCase() === 'l') {
        e.preventDefault();
        flip();
      } else if (layout === 'ide' && e.ctrlKey && !e.shiftKey && !e.metaKey && e.code === 'KeyB') {
        // Ctrl+B hides or shows the Explorer; Ctrl+Alt+B the Assistant (VS Code's side bar and secondary side bar).
        e.preventDefault();
        e.stopPropagation();
        setPanelPrefs(e.altKey ? { assist: !panelPrefs.assist } : { explorer: !panelPrefs.explorer });
      } else if (e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey && e.code === 'Backquote') {
        // Ctrl+`: show or hide the terminal (capture phase, so it also works while the terminal has focus).
        e.preventDefault();
        e.stopPropagation();
        toggleTerminal();
      }
    };
    const side = (e: Event) => {
      if (layout !== 'ide') return;
      const d = (e as CustomEvent<'explorer' | 'assist'>).detail;
      setPanelPrefs(d === 'assist' ? { assist: !panelPrefs.assist } : { explorer: !panelPrefs.explorer });
    };
    window.addEventListener(TOGGLE_SIDE_EVENT, side);
    window.addEventListener(TOGGLE_LAYOUT_EVENT, flip);
    window.addEventListener(TOGGLE_TERMINAL_EVENT, toggleTerminal);
    window.addEventListener('keydown', key, true);
    return () => {
      window.removeEventListener(TOGGLE_SIDE_EVENT, side);
      window.removeEventListener(TOGGLE_LAYOUT_EVENT, flip);
      window.removeEventListener(TOGGLE_TERMINAL_EVENT, toggleTerminal);
      window.removeEventListener('keydown', key, true);
    };
  });

  // App-wide shortcuts: Alt+1..9 jump to a pane, F6 / Shift+F6 cycle focus through the panes on screen, Ctrl+N shows the Assistant.
  useEffect(() => {
    if (!isActive) return;
    const h = (e: Event) => {
      const d = (e as CustomEvent<{ area?: Area; index?: number; cycle?: 1 | -1; auto?: boolean; projectId?: string }>).detail;
      if (d.auto) {
        // The agent opened or changed a file: the Agent layout shows its Code tab, focus stays where the user is typing.
        if (layout === 'chat' && d.area === 'editor' && d.projectId === projectId) {
          setSide('code');
          setActive('assistant');
        }
        return;
      }
      if (d.area) goTo(d.area);
      else if (d.index != null) {
        const p = RAIL[d.index];
        if (p) goTo(p.area);
      } else if (d.cycle) {
        const regions = [...document.querySelectorAll<HTMLElement>('[id^="region-"]')].filter((el) => el.offsetParent !== null && el.getClientRects().length > 0);
        if (!regions.length) return;
        const at = regions.findIndex((el) => el.contains(document.activeElement));
        const next = regions[(at + d.cycle + regions.length) % regions.length]!;
        next.focus();
        const area = next.id.slice('region-'.length) as Area;
        if (PANELS.some((p) => p.area === area)) setActive(area);
      }
    };
    window.addEventListener(GO_PANE_EVENT, h);
    return () => window.removeEventListener(GO_PANE_EVENT, h);
  });

  // An agent drew on a board in this project (draw_flow / add_note, or an approved board patch): show the Board, without
  // taking focus, so the drawing is seen being made (DrawPanel / board-reveal.ts draw it in). Only the project on screen.
  const api = useApi();
  useEffect(
    () =>
      api.events?.on('agent:changed', (e) => {
        if (e.kind !== 'board' || e.projectId !== projectId || !isActive) return;
        setPendingReveal(projectId, e.path);
        if (layout === 'chat') {
          markSeen('draw');
          setModePrefs({ layout, side: 'draw' });
          setSideOpen(true);
        } else if (view !== 'draw') {
          markSeen('draw');
          setView('draw');
          // Keep the Assistant on screen when the user was working in it.
          setBoardLive(view === 'workspace' || view === 'assistant');
        }
      }),
  );

  useEffect(() => {
    if (!moreOpen) return;
    const away = (e: MouseEvent) => {
      if (!moreRef.current?.contains(e.target as Node)) setMoreOpen(false);
    };
    const esc = (e: globalThis.KeyboardEvent) => e.key === 'Escape' && setMoreOpen(false);
    window.addEventListener('mousedown', away);
    window.addEventListener('keydown', esc);
    return () => {
      window.removeEventListener('mousedown', away);
      window.removeEventListener('keydown', esc);
    };
  }, [moreOpen]);

  // The rail highlights the panel that holds focus.
  const onFocus = (e: FocusEvent<HTMLDivElement>) => {
    const area = (e.target as HTMLElement).closest<HTMLElement>('[data-area]')?.dataset['area'] as Area | undefined;
    if (area) setActive(area);
  };

  return (
    <>
    <div
      className="workbench"
      data-view={layout === 'chat' ? 'chat' : view}
      data-layout={layout}
      data-side={layout === 'chat' ? side : undefined}
      data-sidefull={layout === 'chat' && sideOpen && sideFull ? '' : undefined}
      data-sideclosed={layout === 'chat' && !sideOpen ? '' : undefined}
      data-sidepanel={panelPrefs.side}
      data-codetree={layout === 'chat' && side === 'code' ? (treeShown ? 'shown' : 'hidden') : undefined}
      data-changestab={layout === 'chat' && side === 'session' ? changesTab : undefined}
      data-term={panelPrefs.term ? 'open' : 'closed'}
      data-explorer={layout === 'ide' && !panelPrefs.explorer ? 'closed' : undefined}
      data-assist={layout === 'ide' && !panelPrefs.assist ? 'closed' : undefined}
      data-boardlive={layout === 'ide' && view === 'draw' && boardLive ? '' : undefined}
      data-resizing={dragging ? '' : undefined}
      style={sizeStyle as CSSProperties}
      onFocus={onFocus}
    >
      <header className="topbar">
        <div className="brand-row">
          <h1 className="brand">
            <Icon name="logo" />
            Orbyte
          </h1>
          {menu?.(goTo)}
          {tabs}
        </div>
        <div className="topbar-title">{title}</div>
        <div className="topbar-right">
          {layout === 'chat' && (
            <div role="tablist" aria-label="Side pane" className="side-tablist">
              {SIDE_MAIN.map((a) => {
                const p = sideMeta(a);
                return (
                  <button
                    key={a}
                    type="button"
                    role="tab"
                    className="side-tab"
                    data-point={POINT_OF[a]}
                    aria-selected={sideOpen && side === a}
                    title={sideOpen && side === a ? `Close ${p.name}` : `Open ${p.name}`}
                    onClick={() => toggleSide(a)}
                  >
                    <Icon name={p.icon} />
                    {p.name}
                  </button>
                );
              })}
              <div className="rail-more side-more" ref={moreRef}>
                <button
                  type="button"
                  className="side-tab"
                  data-icon-only=""
                  data-point="more-views"
                  aria-label="More views"
                  title="More views"
                  aria-haspopup="menu"
                  aria-expanded={moreOpen}
                  aria-current={sideOpen && SIDE_MORE.includes(side) ? 'true' : undefined}
                  onClick={() => setMoreOpen((o) => !o)}
                >
                  <Icon name="more" />
                </button>
                {moreOpen ? (
                  <ul className="ctx-menu rail-more-menu side-more-menu" role="menu" aria-label="More views">
                    {SIDE_MORE.map((a) => {
                      const p = sideMeta(a);
                      return (
                        <li key={a} role="none">
                          <button
                            type="button"
                            role="menuitem"
                            data-point={POINT_OF[a]}
                            aria-current={sideOpen && side === a ? 'true' : undefined}
                            onClick={() => {
                              setMoreOpen(false);
                              if (!(sideOpen && side === a)) toggleSide(a);
                            }}
                          >
                            <Icon name={p.icon} />
                            <span>{p.name}</span>
                            {a === 'help' ? <kbd>F1</kbd> : null}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </div>
            </div>
          )}
          <UpdateBadge enabled={settings.updateCheck || settings.updateDownload} download={settings.updateDownload} />
          <button
            type="button"
            className="icon-btn ghost voice-btn"
            data-point="voice-button"
            aria-pressed={settings.voiceCommands}
            aria-label={settings.voiceCommands ? 'Hold to talk' : 'Turn on voice commands'}
            title={settings.voiceCommands ? `Hold to talk (or hold ${settings.voiceKey})` : 'Turn on voice commands'}
            onPointerDown={(e) => {
              if (!settings.voiceCommands || e.button !== 0) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              window.dispatchEvent(new CustomEvent(VOICE_BUTTON_EVENT, { detail: 'down' }));
            }}
            onPointerUp={() => settings.voiceCommands && window.dispatchEvent(new CustomEvent(VOICE_BUTTON_EVENT, { detail: 'up' }))}
            onPointerCancel={() => settings.voiceCommands && window.dispatchEvent(new CustomEvent(VOICE_BUTTON_EVENT, { detail: 'up' }))}
            onClick={() => {
              if (!settings.voiceCommands) void useStore.getState().update({ voiceCommands: true });
            }}
          >
            <Icon name="mic" />
          </button>
          {layout === 'ide' && (
            <div className="panel-toggles" role="group" aria-label="Show or hide panels">
              <button type="button" className="icon-btn ghost" data-point="toggle-explorer" aria-pressed={panelPrefs.explorer} aria-label={panelPrefs.explorer ? 'Hide Explorer' : 'Show Explorer'} title={panelPrefs.explorer ? 'Hide Explorer (Ctrl+B)' : 'Show Explorer (Ctrl+B)'} onClick={() => setPanelPrefs({ explorer: !panelPrefs.explorer })}>
                <Icon name="sidebar" />
              </button>
              <button type="button" className="icon-btn ghost" data-point="toggle-assistant" aria-pressed={panelPrefs.assist} aria-label={panelPrefs.assist ? 'Hide Assistant' : 'Show Assistant'} title={panelPrefs.assist ? 'Hide Assistant (Ctrl+Alt+B)' : 'Show Assistant (Ctrl+Alt+B)'} onClick={() => setPanelPrefs({ assist: !panelPrefs.assist })}>
                <Icon name="sidebarRight" />
              </button>
            </div>
          )}
          <div className="layout-toggle" data-point="layout-toggle" role="group" aria-label="Layout" title="Switch layout (Ctrl+Alt+L)">
            {(['ide', 'chat'] as const).map((m) => (
              <button key={m} type="button" className="layout-btn" aria-pressed={layout === m} onClick={() => setLayout(m)}>
                {m === 'ide' ? 'IDE' : 'Agent'}
              </button>
            ))}
          </div>
          {layout === 'chat' && (
            <button
              ref={triggerRef}
              type="button"
              className="icon-btn ghost"
              data-point="settings-button"
              aria-label="Settings"
              title="Settings"
              aria-haspopup="dialog"
              aria-expanded={settingsOpen}
              aria-controls={SETTINGS_PANEL_ID}
              onClick={() => setSettingsOpen((o) => !o)}
            >
              <Icon name="settings" />
            </button>
          )}
        </div>
      </header>
      {layout !== 'chat' && (
      <nav className="rail" aria-label="Panels" data-off={RAIL.some((p) => p.area === active) ? undefined : ''} style={{ '--rail-index': Math.max(0, RAIL.findIndex((p) => p.area === active)) } as CSSProperties}>
        <span className="rail-indicator" aria-hidden="true" />
        {RAIL.map((p) => (
          <button
            key={p.key}
            type="button"
            className="rail-btn"
            data-point={POINT_OF[p.area]}
            aria-label={`Go to ${p.name}`}
            aria-current={active === p.area || (p.area === 'explorer' && active === 'editor') ? 'true' : undefined}
            data-open={p.area === 'terminal' && panelPrefs.term && view === 'workspace' ? '' : undefined}
            title={p.area === 'terminal' ? `${p.name} (Ctrl+\`)` : p.name}
            onClick={() => (p.area === 'terminal' && active === 'terminal' ? toggleTerminal() : goTo(p.area))}
          >
            <Icon name={p.icon} />
          </button>
        ))}
        {visitor ? (
          <button type="button" className="rail-btn rail-visitor" aria-label={`Go to ${visitor.name}`} aria-current="true" title={visitor.name} onClick={() => goTo(visitor.area)}>
            <Icon name={visitor.icon} />
          </button>
        ) : null}
        <div className="rail-more" ref={moreRef}>
          <button
            type="button"
            className="rail-btn"
            data-point="more-views"
            aria-label="More views"
            title="More views"
            aria-haspopup="menu"
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen((o) => !o)}
          >
            <Icon name="more" />
          </button>
          {moreOpen ? (
            <ul className="ctx-menu rail-more-menu" role="menu" aria-label="More views">
              {MORE.map((m) => (
                <li key={m.key} role="none">
                  <button
                    type="button"
                    role="menuitem"
                    data-point={POINT_OF[m.area]}
                    aria-label={`Go to ${m.name}`}
                    aria-current={active === m.area ? 'true' : undefined}
                    onClick={() => {
                      setMoreOpen(false);
                      goTo(m.area);
                    }}
                  >
                    <Icon name={m.icon} />
                    <span>{m.name}</span>
                    {m.area === 'help' ? <kbd>F1</kbd> : null}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
        <span className="rail-spacer" />
        <button
          ref={triggerRef}
          type="button"
          className="rail-btn"
          data-point="settings-button"
          aria-label="Settings"
          title="Settings"
          aria-haspopup="dialog"
          aria-expanded={settingsOpen}
          aria-controls={SETTINGS_PANEL_ID}
          onClick={() => setSettingsOpen((o) => !o)}
        >
          <Icon name="settings" />
        </button>
      </nav>
      )}
      {layout === 'chat' && sideOpen && (
        <div className="side-tabs" ref={sideTabsRef}>
          <span className="side-title" title={sideMeta(side).name}>
            <Icon name={sideMeta(side).icon} />
            <span className="side-title-text">{sideMeta(side).name}</span>
          </span>
          <span className="side-actions">
            {side === 'session' ? (
              <span className="changes-switch" role="tablist" aria-label="Changes or Git">
                {(['changes', 'git'] as const).map((t) => (
                  <button key={t} type="button" role="tab" className="side-subtab" data-point={t === 'git' ? 'source-control' : undefined} aria-label={t === 'git' ? 'Git' : 'Changes'} title={t === 'git' ? 'Git' : 'Changes'} aria-selected={changesTab === t} onClick={() => { setChangesTab(t); setActive(t === 'git' ? 'scm' : 'session'); }}>
                    <Icon name={t === 'git' ? 'gitBranch' : 'layers'} />
                    <span className="side-btn-text">{t === 'git' ? 'Git' : 'Changes'}</span>
                  </button>
                ))}
              </span>
            ) : null}
            {side === 'code' ? (
              <button type="button" className="icon-btn ghost" data-point="terminal-button" aria-pressed={panelPrefs.term} aria-label={panelPrefs.term ? 'Hide terminal' : 'Show terminal'} title={panelPrefs.term ? 'Hide terminal (Ctrl+`)' : 'Show terminal (Ctrl+`)'} onClick={toggleTerminal}>
                <Icon name="terminal" />
              </button>
            ) : null}
            {side === 'code' ? (
              <button type="button" className="icon-btn ghost" aria-pressed={treeShown} aria-label={treeShown ? 'Hide file tree' : 'Show file tree'} title={treeShown ? 'Hide file tree' : 'Show file tree'} onClick={() => setTreeShown(!treeShown)}>
                <Icon name="sidebar" />
              </button>
            ) : null}
            <button type="button" className="side-full" aria-pressed={sideFull} aria-label={sideFull ? 'Split view' : 'Full width'} title={sideFull ? 'Split view' : 'Full width'} onClick={() => setSideFull((f) => !f)}>
              <Icon name={sideFull ? 'minimize' : 'maximize'} />
              <span className="side-btn-text">{sideFull ? 'Split view' : 'Full width'}</span>
            </button>
            <button type="button" className="icon-btn ghost" aria-label="Close side pane" title="Close" onClick={() => toggleSide(side)}>
              <Icon name="x" />
            </button>
          </span>
        </div>
      )}
      {PANELS.map((p) => {
        const Tag = p.area === 'editor' ? 'main' : 'section';
        return (
          <Tag
            key={p.area}
            id={`region-${p.area}`}
            data-area={p.area}
            tabIndex={-1}
            className={`panel area-${p.area}`}
            aria-labelledby={`panel-${p.area}`}
          >
            <h2 id={`panel-${p.area}`}>
              <Icon name={p.icon} />
              {p.name}
            </h2>
            {slots[p.area] && (!LAZY.includes(p.area) || seen.has(p.area)) ? (
              <div className="panel-body panel-body-fill">{slots[p.area]}</div>
            ) : (
              <div className="panel-body empty">
                <Icon name={p.icon} />
                <span>{p.hint}</span>
              </div>
            )}
          </Tag>
        );
      })}
      {SPLITS.map((s) => (
        <div
          key={s.key}
          role="separator"
          tabIndex={0}
          className={`split split-${s.key}`}
          aria-label={s.label}
          aria-orientation={s.axis === 'x' ? 'vertical' : 'horizontal'}
          aria-valuemin={s.min}
          aria-valuemax={s.max}
          aria-valuenow={sizes[s.key]}
          title="Drag to resize. Double-click to reset."
          data-dragging={dragging === s.key ? '' : undefined}
          onPointerDown={onSplitDown(s)}
          onPointerMove={onSplitMove(s)}
          onPointerUp={onSplitUp}
          onPointerCancel={onSplitUp}
          onDoubleClick={() => resize(s, undefined)}
          onKeyDown={onSplitKey(s)}
        />
      ))}
      <footer className="statusbar" aria-label="Status">
        {statusStart}
        <span role="status">
          {info?.safeMode && (
            <span className="danger" title={info.safeModeReason || undefined}>
              Safe mode: {info.safeModeReason || 'unknown cause'}
            </span>
          )}
          <span className="status-version" title={info?.version ? `v${info.version}` : undefined}>{info?.version ? `v${info.version}` : loaded ? 'Unknown version' : 'Loading…'}</span>
        </span>
        {/* The window's session line lives in the on-screen project's status bar: one bar, not two. */}
        {isActive && <StatusLine />}
        <span className="status-end">
          {statusEnd}
          
        </span>
      </footer>
    </div>
    {settingsOpen && <SettingsPanel useStore={useStore} onClose={closeSettings} triggerRef={triggerRef} />}
    </>
  );
}
