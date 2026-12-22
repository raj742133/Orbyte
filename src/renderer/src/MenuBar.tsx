// File / Edit / View menu bar. Every entry is a fixed built-in action (the same ones the command palette and the
// keyboard shortcuts run); nothing here executes user or model supplied text.
import { closeTabs } from './close-tabs';
import { type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { TOGGLE_LAYOUT_EVENT, TOGGLE_TERMINAL_EVENT } from './layout-mode';
import { OPEN_SETTINGS_EVENT } from './CommandPalette';
import type { WorkspaceStore } from './workspace-store';
import type { AppStore } from './store';
import { OPEN_ONBOARDING_EVENT } from './Onboarding';
import { OPEN_SETUP_EVENT } from './sign-in';

interface Item {
  label: string;
  hint?: string;
  /** A switch (role menuitemcheckbox) when set. */
  checked?: boolean;
  run(): void;
}

const fire = (key: string, extra: KeyboardEventInit = {}) =>
  window.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true, ...extra }));

export function MenuBar({ useWs, goTo, useStore }: { useWs: WorkspaceStore; goTo: (area: 'explorer' | 'scm' | 'editor' | 'assistant' | 'terminal' | 'session' | 'skills' | 'extensions' | 'notes' | 'draw' | 'browser' | 'missions' | 'help') => void; useStore?: AppStore }) {
  const [open, setOpen] = useState<string | null>(null);
  const voiceOn = useStore?.((s) => s.settings.voiceCommands) ?? false;
  const voiceKey = useStore?.((s) => s.settings.voiceKey) ?? 'Ctrl+Alt+Space';
  const root = useRef<HTMLDivElement>(null);
  const ws = () => useWs.getState();

  const menus: Record<string, Item[]> = {
    File: [
      { label: 'Open Folder…', run: () => void ws().openFolder() },
      { label: 'Save', hint: 'Ctrl+S', run: () => void ws().save() },
      { label: 'Save All', hint: 'Ctrl+Shift+S', run: () => void ws().saveAll() },
      {
        label: 'Close Editor',
        hint: 'Ctrl+W',
        run: () => {
          const f = ws().file;
          if (f) void closeTabs({ getState: ws }, [f.path]);
        },
      },
      { label: 'Reopen Closed Editor', hint: 'Ctrl+Shift+T', run: () => void ws().reopenClosed() },
      { label: 'Settings…', hint: 'Ctrl+,', run: () => window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_EVENT)) },
    ],
    Edit: [
      { label: 'Go to File…', hint: 'Ctrl+P', run: () => fire('p') },
      { label: 'Find in Files', hint: 'Ctrl+Shift+F', run: () => fire('f', { shiftKey: true }) },
      { label: 'Go to Line…', hint: 'Ctrl+G', run: () => fire('g') },
      { label: 'Refresh Explorer', run: () => void ws().syncFromDisk() },
    ],
    View: [
      { label: 'Command Palette…', hint: 'Ctrl+Shift+P', run: () => fire('p', { shiftKey: true }) },
      { label: 'Code (Explorer)', run: () => goTo('explorer') },
      { label: 'Search in Files', hint: 'Ctrl+Shift+F', run: () => fire('f', { shiftKey: true }) },
      { label: 'Source Control', run: () => goTo('scm') },
      { label: 'Editor', run: () => goTo('editor') },
      { label: 'Assistant', run: () => goTo('assistant') },
      { label: 'Terminal', run: () => goTo('terminal') },
      { label: 'Toggle Terminal', hint: 'Ctrl+`', run: () => window.dispatchEvent(new CustomEvent(TOGGLE_TERMINAL_EVENT)) },
      { label: 'Changes', run: () => goTo('session') },
      { label: 'Skills', run: () => goTo('skills') },
      { label: 'Extensions', run: () => goTo('extensions') },
      { label: 'Notes', run: () => goTo('notes') },
      { label: 'Board', run: () => goTo('draw') },
      { label: 'Browser', run: () => goTo('browser') },
      { label: 'Missions', run: () => goTo('missions') },
      { label: 'Toggle IDE / Agent Layout', hint: 'Ctrl+Alt+L', run: () => window.dispatchEvent(new CustomEvent(TOGGLE_LAYOUT_EVENT)) },
      ...(useStore ? [{ label: 'Voice commands', hint: `Hold ${voiceKey}`, checked: voiceOn, run: () => void useStore.getState().update({ voiceCommands: !voiceOn }) }] : []),
    ],
    Help: [
      { label: 'Guide and Shortcuts', hint: 'F1', run: () => goTo('help') },
      { label: 'Welcome Tour…', run: () => window.dispatchEvent(new Event(OPEN_ONBOARDING_EVENT)) },
      { label: 'Set Up Agents…', run: () => window.dispatchEvent(new Event(OPEN_SETUP_EVENT)) },
    ],
  };
  const names = Object.keys(menus);

  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => {
      if (!root.current?.contains(e.target as Node)) setOpen(null);
    };
    window.addEventListener('mousedown', away);
    window.addEventListener('blur', () => setOpen(null));
    return () => window.removeEventListener('mousedown', away);
  }, [open]);

  const onKey = (e: KeyboardEvent) => {
    if (!open) return;
    if (e.key === 'Escape') setOpen(null);
    else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const i = names.indexOf(open);
      setOpen(names[(i + (e.key === 'ArrowRight' ? 1 : names.length - 1)) % names.length] ?? null);
    }
  };

  return (
    <div className="menubar" role="menubar" aria-label="Application menu" data-point="menu-bar" ref={root} onKeyDown={onKey}>
      {names.map((name) => (
        <div key={name} className="menubar-group">
          <button
            type="button"
            role="menuitem"
            aria-haspopup="menu"
            aria-expanded={open === name}
            className="menubar-btn"
            onClick={() => setOpen(open === name ? null : name)}
            onMouseEnter={() => open && setOpen(name)}
          >
            {name}
          </button>
          {open === name && (
            <ul className="ctx-menu menubar-menu" role="menu" aria-label={name}>
              {menus[name]!.map((it) => (
                <li key={it.label} role="none">
                  <button
                    type="button"
                    role={it.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
                    aria-checked={it.checked}
                    data-checked={it.checked ? '' : undefined}
                    onClick={() => {
                      setOpen(null);
                      // Run after the menu has closed so a command that opens an overlay is not fighting it for focus.
                      setTimeout(it.run, 0);
                    }}
                  >
                    {it.checked !== undefined ? <span className="menubar-check" aria-hidden="true">{it.checked ? '✓' : ''}</span> : null}
                    <span>{it.label}</span>
                    {it.hint && <span className="menubar-hint">{it.hint}</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ))}
    </div>
  );
}
