import { type CSSProperties, type FocusEvent, type KeyboardEvent, type PointerEvent, type ReactNode, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useIsActive } from './project-api';
import { SIGN_IN_EVENT } from './AssistantPane';
import { Icon } from './icons';
import { getDesign, mirrorsSides, subscribeDesign } from './design';
import { type LayoutMode, type SideArea, SIDE_AREAS, TOGGLE_LAYOUT_EVENT, isSideArea, getModePrefs, setModePrefs, subscribeModePrefs } from './layout-mode';
import { SETTINGS_PANEL_ID, SettingsPanel } from './SettingsPanel';
import type { AppStore } from './store';
import { applyAppearance } from './theme';

const PANELS = [
  { name: 'Explorer', area: 'explorer', icon: 'folder', hint: 'No folder open.' },
  { name: 'Source Control', area: 'scm', icon: 'gitBranch', hint: 'Open a folder to use Git.' },
  { name: 'Editor', area: 'editor', icon: 'fileCode', hint: 'Open a file to start editing.' },
  { name: 'Assistant', area: 'assistant', icon: 'bot', hint: 'No provider connected.' },
  { name: 'Terminal', area: 'terminal', icon: 'terminal', hint: 'No terminal running.' },
  { name: 'Preview', area: 'preview', icon: 'preview', hint: 'Nothing to preview.' },
  { name: 'Changes', area: 'session', icon: 'layers', hint: 'Nothing to show yet.' },
  { name: 'Skills', area: 'skills', icon: 'puzzle', hint: 'No skills installed.' },
  { name: 'Notes', area: 'notes', icon: 'fileText', hint: 'Open a folder to keep notes.' },
  { name: 'Draw', area: 'draw', icon: 'pencil', hint: 'Open a folder to keep drawings.' },
  { name: 'Browser', area: 'browser', icon: 'globe', hint: 'Browse the web.' },
] as const;

type Area = (typeof PANELS)[number]['area'];
// Source Control is a tile of its own in the workspace, but it has no rail button (the Explorer's button reaches it).
const RAIL = PANELS.filter((p) => p.area !== 'scm');
export type PanelSlots = Partial<Record<Area, ReactNode>>;
type View = 'workspace' | 'assistant' | 'preview' | 'session' | 'skills' | 'notes' | 'draw' | 'browser';
const viewOf = (a: Area): View => (a === 'assistant' || a === 'preview' || a === 'session' || a === 'skills' || a === 'notes' || a === 'draw' || a === 'browser' ? a : 'workspace');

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
  /** Extra status-bar items: before the version, and on the right. */
  statusStart?: ReactNode;
  statusEnd?: ReactNode;
}

export function App({ useStore, slots = {}, title, menu, statusStart, statusEnd }: Props) {
  const settings = useStore((s) => s.settings);
  const info = useStore((s) => s.info);
  const loaded = useStore((s) => s.loaded);
  const isActive = useIsActive();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [active, setActive] = useState<Area>('editor');
  const [view, setView] = useState<View>('workspace');
  // The notepad is only mounted once it has been opened, so projects that never use it pay nothing.
  const [notesSeen, setNotesSeen] = useState(false);
  const [drawSeen, setDrawSeen] = useState(false); // same for the drawing board (a large bundle)
  const [browserSeen, setBrowserSeen] = useState(false); // and the browser (no web view is created until it is opened)
  const prefs = useSyncExternalStore(subscribeModePrefs, getModePrefs);
  const [sideFull, setSideFull] = useState(false); // chat layout: the side pane takes the whole width
  const [sideOpen, setSideOpen] = useState(true); // chat layout: the side pane is shown (the top-right tabs open and close it)
  const { layout, side } = prefs;
  const markSeen = (area: Area) => {
    if (area === 'notes') setNotesSeen(true);
    if (area === 'draw') setDrawSeen(true);
    if (area === 'browser') setBrowserSeen(true);
  };
  // The layout is shared by every project (see layout-mode.ts); a flip made elsewhere is followed by the effect below.
  const seenLayout = useRef(layout);
  const applyLayout = (next: LayoutMode) => {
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
    setActive(area);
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
    if (layout === 'chat' && (area === 'assistant' || isSideArea(area))) {
      // Both panes are already on screen: choose what the side pane shows and focus.
      if (isSideArea(area)) setSide(area);
      else setSideFull(false);
      setActive(area);
      requestAnimationFrame(() => document.getElementById(`region-${area}`)?.focus());
      return;
    }
    if (layout === 'chat') {
      // Explorer, Editor and Terminal only exist in the IDE layout.
      seenLayout.current = 'ide';
      setModePrefs({ layout: 'ide', side });
      setSideFull(false);
    }
    markSeen(area);
    setView(viewOf(area));
    setActive(area);
    // Focus after the view switch has rendered the region visible.
    requestAnimationFrame(() => document.getElementById(`region-${area}`)?.focus());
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
    const r = document.getElementById(`region-${s.key === 'side' ? side : s.area}`)?.getBoundingClientRect();
    return r ? (s.axis === 'x' ? r.width : r.height) : s.min;
  };
  // A design that swaps the Explorer and Assistant sides also swaps which way their splitters grow.
  const mirrored = mirrorsSides(useSyncExternalStore(subscribeDesign, getDesign));
  const signOf = (s: Split) => (mirrored && s.axis === 'x' ? -s.sign : s.sign);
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
  const closeSettings = useCallback(() => setSettingsOpen(false), []);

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
      }
    };
    window.addEventListener(TOGGLE_LAYOUT_EVENT, flip);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener(TOGGLE_LAYOUT_EVENT, flip);
      window.removeEventListener('keydown', key);
    };
  });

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
        </div>
        <div className="topbar-title">{title}</div>
        <div className="topbar-right">
          {layout === 'chat' && (
            <div role="tablist" aria-label="Side pane" className="side-tablist">
              {SIDE_AREAS.map((a) => {
                const p = PANELS.find((x) => x.area === a)!;
                return (
                  <button
                    key={a}
                    type="button"
                    role="tab"
                    className="side-tab"
                    aria-selected={sideOpen && side === a}
                    title={sideOpen && side === a ? `Close ${p.name}` : `Open ${p.name}`}
                    onClick={() => toggleSide(a)}
                  >
                    <Icon name={p.icon} />
                    {p.name}
                  </button>
                );
              })}
            </div>
          )}
          <div className="layout-toggle" role="group" aria-label="Layout" title="Switch layout (Ctrl+Alt+L)">
            {(['ide', 'chat'] as const).map((m) => (
              <button key={m} type="button" className="layout-btn" aria-pressed={layout === m} onClick={() => setLayout(m)}>
                {m === 'ide' ? 'IDE' : 'Chat'}
              </button>
            ))}
          </div>
          {layout === 'chat' && (
            <button
              ref={triggerRef}
              type="button"
              className="icon-btn ghost"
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
      <nav className="rail" aria-label="Panels" style={{ '--rail-index': Math.max(0, RAIL.findIndex((p) => p.area === (active === 'scm' ? 'explorer' : active))) } as CSSProperties}>
        <span className="rail-indicator" aria-hidden="true" />
        {RAIL.map((p) => (
          <button
            key={p.area}
            type="button"
            className="rail-btn"
            aria-label={`Go to ${p.name}`}
            aria-current={active === p.area ? 'true' : undefined}
            title={p.name}
            onClick={() => goTo(p.area)}
          >
            <Icon name={p.icon} />
          </button>
        ))}
        <span className="rail-spacer" />
        <button
          ref={triggerRef}
          type="button"
          className="rail-btn"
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
        <div className="side-tabs">
          <span className="side-title">
            <Icon name={PANELS.find((x) => x.area === side)!.icon} />
            {PANELS.find((x) => x.area === side)!.name}
          </span>
          <span className="side-actions">
            <button type="button" className="side-full" aria-pressed={sideFull} onClick={() => setSideFull((f) => !f)}>
              {sideFull ? 'Split view' : 'Full width'}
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
            {slots[p.area] && (p.area !== 'notes' || notesSeen) && (p.area !== 'draw' || drawSeen) && (p.area !== 'browser' || browserSeen) ? (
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
          <span>{info?.version ? `v${info.version}` : loaded ? 'Unknown version' : 'Loading…'}</span>
        </span>
        <span className="status-end">
          {statusEnd}
          {info?.startupMs != null && <span className="status-low">Started in {info.startupMs} ms</span>}
        </span>
      </footer>
    </div>
    {settingsOpen && <SettingsPanel useStore={useStore} onClose={closeSettings} triggerRef={triggerRef} />}
    </>
  );
}
