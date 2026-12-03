import { type CSSProperties, type FocusEvent, type KeyboardEvent, type PointerEvent, type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { useIsActive } from './project-api';
import { SIGN_IN_EVENT } from './AssistantPane';
import { Icon } from './icons';
import { SETTINGS_PANEL_ID, SettingsPanel } from './SettingsPanel';
import type { AppStore } from './store';
import { applyAppearance } from './theme';

const PANELS = [
  { name: 'Explorer', area: 'explorer', icon: 'folder', hint: 'No folder open.' },
  { name: 'Editor', area: 'editor', icon: 'fileCode', hint: 'Open a file to start editing.' },
  { name: 'Assistant', area: 'assistant', icon: 'bot', hint: 'No provider connected.' },
  { name: 'Terminal', area: 'terminal', icon: 'terminal', hint: 'No terminal running.' },
  { name: 'Preview', area: 'preview', icon: 'preview', hint: 'Nothing to preview.' },
  { name: 'Skills', area: 'skills', icon: 'puzzle', hint: 'No skills installed.' },
  { name: 'Notes', area: 'notes', icon: 'fileText', hint: 'Open a folder to keep notes.' },
  { name: 'Draw', area: 'draw', icon: 'pencil', hint: 'Open a folder to keep drawings.' },
  { name: 'Browser', area: 'browser', icon: 'globe', hint: 'Browse the web.' },
] as const;

type Area = (typeof PANELS)[number]['area'];
export type PanelSlots = Partial<Record<Area, ReactNode>>;
type View = 'workspace' | 'assistant' | 'preview' | 'skills' | 'notes' | 'draw' | 'browser';
const viewOf = (a: Area): View => (a === 'assistant' || a === 'preview' || a === 'skills' || a === 'notes' || a === 'draw' || a === 'browser' ? a : 'workspace');

// Draggable dividers. Each one owns a CSS size variable on the workbench; defaults stay in tokens.css.
const SPLITS = [
  { key: 'sidebar', cssVar: '--sidebar-width', area: 'explorer', axis: 'x', sign: 1, min: 180, max: 520, label: 'Resize Explorer' },
  { key: 'dock', cssVar: '--dock-width', area: 'assistant', axis: 'x', sign: -1, min: 300, max: 720, label: 'Resize Assistant' },
  { key: 'bottom', cssVar: '--bottom-panel-height', area: 'terminal', axis: 'y', sign: -1, min: 120, max: 640, label: 'Resize Terminal' },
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
  const goTo = (area: Area) => {
    if (area === 'notes') setNotesSeen(true);
    if (area === 'draw') setDrawSeen(true);
    if (area === 'browser') setBrowserSeen(true);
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
    const r = document.getElementById(`region-${s.area}`)?.getBoundingClientRect();
    return r ? (s.axis === 'x' ? r.width : r.height) : s.min;
  };
  const onSplitDown = (s: Split) => (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { pos: s.axis === 'x' ? e.clientX : e.clientY, size: measure(s) };
    setDragging(s.key);
  };
  const onSplitMove = (s: Split) => (e: PointerEvent<HTMLDivElement>) => {
    if (!drag.current || dragging !== s.key) return;
    resize(s, drag.current.size + s.sign * ((s.axis === 'x' ? e.clientX : e.clientY) - drag.current.pos));
  };
  const onSplitUp = () => {
    drag.current = null;
    setDragging(null);
  };
  const onSplitKey = (s: Split) => (e: KeyboardEvent<HTMLDivElement>) => {
    const grow = s.axis === 'x' ? (s.sign > 0 ? 'ArrowRight' : 'ArrowLeft') : 'ArrowUp';
    const shrink = s.axis === 'x' ? (s.sign > 0 ? 'ArrowLeft' : 'ArrowRight') : 'ArrowDown';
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

  // The rail highlights the panel that holds focus.
  const onFocus = (e: FocusEvent<HTMLDivElement>) => {
    const area = (e.target as HTMLElement).closest<HTMLElement>('[data-area]')?.dataset['area'] as Area | undefined;
    if (area) setActive(area);
  };

  return (
    <>
    <div className="workbench" data-view={view} data-resizing={dragging ? '' : undefined} style={sizeStyle as CSSProperties} onFocus={onFocus}>
      <header className="topbar">
        <div className="brand-row">
          <h1 className="brand">
            <Icon name="logo" />
            Orbyte
          </h1>
          {menu?.(goTo)}
        </div>
        <div className="topbar-title">{title}</div>
      </header>
      <nav className="rail" aria-label="Panels" style={{ '--rail-index': Math.max(0, PANELS.findIndex((p) => p.area === active)) } as CSSProperties}>
        <span className="rail-indicator" aria-hidden="true" />
        {PANELS.map((p) => (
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
