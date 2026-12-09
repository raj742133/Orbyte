// Project tabs and the running-agents list. A thin strip under the workbench: one tab per open project with a status
// dot (running agents), a + to open another, and an Agents popover that lists what is running where.
// Right-click a tab (or Shift+F10) to give the project a colour; it shows as the tab's dot and a stripe under the tab, and
// is shared with the Agent layout's sidebar (project-colors.ts).
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { Icon } from './icons';
import type { ProjectSummary } from '../../shared/schemas/projects';
import { isMacPlatform, projectKeyHint } from './app-shortcuts';
import { colorOf, getProjectColors, PROJECT_COLORS, setProjectColor, subscribeProjectColors } from './project-colors';
import { subscribeSideLayout, getSideLayout } from './sidebar-layout';

interface Props {
  list: ProjectSummary[];
  current: string;
  onSelect(id: string): void;
  onAdd(): void;
  onClose(p: ProjectSummary): void;
  /** Display name (folder name or the user's rename). */
  labelOf?(id: string): string;
}


export function ProjectTabs({ list, current, onSelect, onAdd, onClose, labelOf }: Props) {
  const [open, setOpen] = useState(false);
  const label = (p: ProjectSummary, i: number) => labelOf?.(p.id) ?? p.name ?? (i === 0 ? 'Project' : `Project ${i + 1}`);
  const running = list.filter((p) => p.agents > 0);
  const mac = isMacPlatform();
  const colors = useSyncExternalStore(subscribeProjectColors, getProjectColors);
  useSyncExternalStore(subscribeSideLayout, getSideLayout); // a group colour change re-renders the tabs too
  const [menu, setMenu] = useState<{ folder: string; x: number; y: number } | null>(null);
  useEffect(() => {
    if (!menu) return;
    const off = () => setMenu(null);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && off();
    window.addEventListener('click', off);
    window.addEventListener('blur', off);
    window.addEventListener('keydown', esc);
    return () => {
      window.removeEventListener('click', off);
      window.removeEventListener('blur', off);
      window.removeEventListener('keydown', esc);
    };
  }, [menu]);
  // The strip shrinks, then scrolls; once it overflows, a ▾ menu lists every open project (there is no cap on how many).
  const stripRef = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  const [allOpen, setAllOpen] = useState(false);
  const allRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    const check = () => setOverflow(el.scrollWidth > el.clientWidth + 1);
    check();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(check);
    ro.observe(el);
    for (const c of el.children) ro.observe(c);
    return () => ro.disconnect();
  }, [list.length, labelOf]);
  // Keep the active tab in view inside the strip (only the strip scrolls, never the window).
  useEffect(() => {
    const el = stripRef.current;
    const tab = el?.querySelector<HTMLElement>('.project-tab[data-active]');
    if (!el || !tab) return;
    const l = tab.offsetLeft - el.offsetLeft;
    if (l < el.scrollLeft) el.scrollLeft = l;
    else if (l + tab.offsetWidth > el.scrollLeft + el.clientWidth) el.scrollLeft = l + tab.offsetWidth - el.clientWidth;
  }, [current, overflow, list.length]);
  useEffect(() => {
    if (!allOpen) return;
    const away = (e: MouseEvent) => !allRef.current?.contains(e.target as Node) && setAllOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setAllOpen(false);
    window.addEventListener('mousedown', away);
    window.addEventListener('keydown', esc);
    return () => {
      window.removeEventListener('mousedown', away);
      window.removeEventListener('keydown', esc);
    };
  }, [allOpen]);
  return (
    <nav className="project-tabs" aria-label="Open projects" data-overflow={overflow ? '' : undefined}>
      <div role="tablist" className="project-tablist" data-point="project-tabs" ref={stripRef}>
        {list.map((p, i) => {
          const color = colorOf(p.name, colors);
          return (
          <div
            key={p.id}
            className="project-tab"
            data-active={p.id === current ? '' : undefined}
            data-colored={color ? '' : undefined}
            data-testid={`project-tab-${p.id}`}
            style={color ? ({ '--proj-color': color } as CSSProperties) : undefined}
            onContextMenu={(e) => {
              if (!p.name) return; // no folder yet: nothing to key a colour by
              e.preventDefault();
              setMenu({ folder: p.name, x: e.clientX, y: e.clientY });
            }}
          >
            <button type="button" role="tab" aria-selected={p.id === current} className="project-tab-main" title={i < 9 ? `${label(p, i)} (${projectKeyHint(i + 1, mac)})` : label(p, i)} aria-keyshortcuts={i < 9 ? `${mac ? 'Meta' : 'Control'}+${i + 1}` : undefined} onClick={() => onSelect(p.id)}>
              <span className="project-dot" data-open={p.name ? '' : undefined} data-running={p.agents > 0 ? '' : undefined} aria-hidden="true" />
              <span className="project-tab-name" title={label(p, i)}>{label(p, i)}</span>
              {p.agents > 0 ? <span className="project-tab-count" title={`${p.agents} running`}>{p.agents}</span> : null}
            </button>
            {p.id !== 'default' || p.name ? (
              <button type="button" className="project-tab-close" aria-label={`Close ${label(p, i)}`} onClick={() => onClose(p)}>
                <Icon name="x" />
              </button>
            ) : null}
          </div>
          );
        })}
        {menu ? (
          <div className="ctx-menu project-color-menu" role="menu" aria-label={`Colour for ${menu.folder}`} style={{ left: menu.x, top: menu.y }} onClick={(e) => e.stopPropagation()}>
            <div className="proj-colors" role="group" aria-label="Project colour">
              {PROJECT_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  role="menuitemradio"
                  aria-checked={colors[menu.folder] === c}
                  aria-label={`Colour ${c}`}
                  className="proj-swatch"
                  style={{ background: c }}
                  onClick={() => {
                    setProjectColor(menu.folder, colors[menu.folder] === c ? null : c);
                    setMenu(null);
                  }}
                />
              ))}
            </div>
            <button type="button" role="menuitem" className="link-btn" onClick={() => (setProjectColor(menu.folder, null), setMenu(null))}>
              No colour
            </button>
          </div>
        ) : null}
      </div>
      {overflow ? (
        <div className="project-all" ref={allRef}>
          <button type="button" className="project-all-btn" aria-label="All open projects" title="All open projects" aria-haspopup="menu" aria-expanded={allOpen} onClick={() => setAllOpen((o) => !o)}>
            <Icon name="chevronDown" />
          </button>
          {allOpen ? (
            <ul className="ctx-menu project-all-menu" role="menu" aria-label="Open projects">
              {list.map((p, i) => (
                <li key={p.id} role="none">
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={p.id === current}
                    onClick={() => {
                      setAllOpen(false);
                      onSelect(p.id);
                    }}
                  >
                    <span className="project-dot" data-open={p.name ? '' : undefined} data-running={p.agents > 0 ? '' : undefined} style={colorOf(p.name, colors) ? ({ '--proj-color': colorOf(p.name, colors) } as CSSProperties) : undefined} aria-hidden="true" />
                    <span className="project-all-name">{label(p, i)}</span>
                    {i < 9 ? <kbd>{projectKeyHint(i + 1, mac)}</kbd> : null}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      <button type="button" className="project-tab-add" aria-label="Open another project" title="Open another project" onClick={onAdd}>
        <Icon name="plus" />
      </button>
      {/* Shown only while something runs: with nothing running it was an unlabelled-looking "AGENTS" word in the title bar. */}
      {running.length ? (
      <div className="project-agents">
        <button type="button" className="project-agents-btn" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          Agents ({running.reduce((n, p) => n + p.agents, 0)})
        </button>
        {open ? (
          <div className="project-agents-pop" role="dialog" aria-label="Running agents">
            {running.map((p) => (
              <button
                key={p.id}
                type="button"
                className="project-agents-row"
                onClick={() => {
                  onSelect(p.id);
                  setOpen(false);
                }}
              >
                <span>{label(p, list.indexOf(p))}</span>
                <span className="muted">{p.agents} running or waiting</span>
              </button>
            ))}
          </div>
        ) : null}
      </div>
      ) : null}
    </nav>
  );
}
