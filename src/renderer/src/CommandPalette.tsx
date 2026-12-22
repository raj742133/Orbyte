// Command palette (Ctrl+Shift+P) and Go to line (Ctrl+G). Commands are fixed, built-in actions; nothing here runs
// user or model supplied text. Reuses the Finder overlay styles.
import { PALETTES, setPalette } from './appearance';
import { editorSettings, setEditorSetting } from './extensions-state';
import { closeTabs } from './close-tabs';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { WorkspaceStore } from './workspace-store';
import { fuzzyScore } from './Finder';
import type { AppStore } from './store';
import { GO_PANE_EVENT } from './app-shortcuts';
import { TOGGLE_LAYOUT_EVENT, TOGGLE_TERMINAL_EVENT } from './layout-mode';
import { OPEN_ONBOARDING_EVENT } from './Onboarding';
import { OPEN_SETUP_EVENT } from './sign-in';
import { ACCENTS, THEMES } from '../../shared/schemas/app';
import { OPEN_USAGE_EVENT } from './UsageHistory';

/** Opens the Settings panel (App listens). */
export const OPEN_SETTINGS_EVENT = 'orbyte:open-settings';
/** Hides or shows a side panel in the IDE layout; detail 'explorer' or 'assist' (App listens). */
export const TOGGLE_SIDE_EVENT = 'orbyte:toggle-side';

const PANES: [string, string][] = [
  ['explorer', 'Explorer'], ['scm', 'Source Control'], ['editor', 'Editor'], ['assistant', 'Assistant'], ['terminal', 'Terminal'],
  ['session', 'Changes'], ['skills', 'Skills'], ['extensions', 'Extensions'], ['notes', 'Notes'], ['draw', 'Board'],
  ['browser', 'Browser'], ['missions', 'Missions'], ['help', 'Guide and Shortcuts'],
];
const cap = (w: string) => w[0]!.toUpperCase() + w.slice(1);
/** Settings switches the palette can flip, with the words people search for. */
const SWITCHES = [
  ['voiceCommands', 'Voice Commands'], ['autoDraft', 'Draft Commit Messages Automatically'], ['autoFetch', 'Fetch from Remote Automatically'],
  ['ideBridge', 'Claude Code IDE Link'], ['leanChat', 'Lean Chat (fewer tokens)'], ['autoCompact', 'Compact Long Chats Automatically'],
] as const;

interface Command {
  id: string;
  label: string;
  hint?: string;
  run(): void;
}

type Mode = 'commands' | 'line';

export function CommandPalette({ useWs, useStore }: { useWs: WorkspaceStore; useStore?: AppStore }) {
  const [mode, setMode] = useState<Mode | null>(null);
  const [query, setQuery] = useState('');
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);

  const commands: Command[] = useMemo(() => {
    const ws = () => useWs.getState();
    const fire = (key: string, extra: KeyboardEventInit = {}) =>
      window.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true, ...extra }));
    return [
      { id: 'open-folder', label: 'File: Open Folder…', run: () => void ws().openFolder() },
      { id: 'save', label: 'File: Save', hint: 'Ctrl+S', run: () => void ws().save() },
      { id: 'save-all', label: 'File: Save All', hint: 'Ctrl+Shift+S', run: () => void ws().saveAll() },
      {
        id: 'close-tab',
        label: 'File: Close Editor',
        hint: 'Ctrl+W',
        run: () => {
          const f = ws().file;
          if (f) void closeTabs({ getState: ws }, [f.path]);
        },
      },
      { id: 'toggle-wrap', label: 'View: Toggle Word Wrap', hint: 'Alt+Z', run: () => void setEditorSetting({ wordWrap: !editorSettings().wordWrap }) },
      { id: 'toggle-minimap', label: 'View: Toggle Minimap', run: () => void setEditorSetting({ minimap: !editorSettings().minimap }) },
      { id: 'reopen-tab', label: 'File: Reopen Closed Editor', hint: 'Ctrl+Shift+T', run: () => void ws().reopenClosed() },
      { id: 'quick-open', label: 'Go to File…', hint: 'Ctrl+P', run: () => fire('p') },
      { id: 'find-in-files', label: 'Search: Find in Files', hint: 'Ctrl+Shift+F', run: () => fire('f', { shiftKey: true }) },
      { id: 'goto-line', label: 'Go to Line…', hint: 'Ctrl+G', run: () => fire('g') },
      { id: 'refresh', label: 'Explorer: Refresh', run: () => void ws().syncFromDisk() },
      ...PANES.map(([area, name]) => ({ id: `go-${area}`, label: `View: Open ${name}`, run: () => void window.dispatchEvent(new CustomEvent(GO_PANE_EVENT, { detail: { area } })) })),
      { id: 'toggle-terminal', label: 'View: Toggle Terminal', hint: 'Ctrl+`', run: () => void window.dispatchEvent(new CustomEvent(TOGGLE_TERMINAL_EVENT)) },
      { id: 'toggle-layout', label: 'View: Toggle IDE / Agent Layout', hint: 'Ctrl+Alt+L', run: () => void window.dispatchEvent(new CustomEvent(TOGGLE_LAYOUT_EVENT)) },
      { id: 'toggle-explorer', label: 'View: Toggle Explorer', hint: 'Ctrl+B', run: () => void window.dispatchEvent(new CustomEvent(TOGGLE_SIDE_EVENT, { detail: 'explorer' })) },
      { id: 'toggle-assistant', label: 'View: Toggle Assistant', hint: 'Ctrl+Alt+B', run: () => void window.dispatchEvent(new CustomEvent(TOGGLE_SIDE_EVENT, { detail: 'assist' })) },
      { id: 'sticky', label: 'Editor: Toggle Sticky Scroll', run: () => void setEditorSetting({ stickyScroll: !editorSettings().stickyScroll }) },
      ...(['off', 'afterDelay', 'onFocusChange'] as const).map((m) => ({
        id: `autosave-${m}`,
        label: `Editor: Auto Save ${m === 'off' ? 'Off' : m === 'afterDelay' ? 'After a Delay' : 'When Focus Changes'}`,
        run: () => void setEditorSetting({ autoSave: m }),
      })),
      { id: 'font-up', label: 'Editor: Increase Font Size', run: () => void setEditorSetting({ fontSize: Math.min(32, editorSettings().fontSize + 1) }) },
      { id: 'font-down', label: 'Editor: Decrease Font Size', run: () => void setEditorSetting({ fontSize: Math.max(8, editorSettings().fontSize - 1) }) },
      { id: 'usage', label: 'View: Usage History', run: () => void window.dispatchEvent(new CustomEvent(OPEN_USAGE_EVENT)) },
      { id: 'settings', label: 'Preferences: Open Settings', hint: 'Ctrl+,', run: () => void window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_EVENT)) },
      { id: 'updates', label: 'Help: Check for Updates', run: () => void window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_EVENT)) },
      { id: 'tour', label: 'Help: Welcome Tour', run: () => void window.dispatchEvent(new Event(OPEN_ONBOARDING_EVENT)) },
      { id: 'setup', label: 'Agents: Set Up Agents', run: () => void window.dispatchEvent(new Event(OPEN_SETUP_EVENT)) },
      ...(useStore
        ? [
            ...THEMES.map((t) => ({ id: `theme-${t}`, label: `Preferences: Theme ${cap(t)}`, run: () => void useStore.getState().update({ theme: t }) })),
            ...PALETTES.map((p) => ({ id: `palette-${p.id}`, label: `Preferences: Colour Theme ${p.label}`, run: () => setPalette(p.id) })),
            ...ACCENTS.map((a) => ({ id: `accent-${a}`, label: `Preferences: Accent ${cap(a)}`, run: () => void useStore.getState().update({ accent: a }) })),
            ...SWITCHES.map(([k, name]) => ({
              id: `switch-${k}`,
              label: `Preferences: Turn ${useStore.getState().settings[k] ? 'Off' : 'On'} ${name}`,
              run: () => void useStore.getState().update({ [k]: !useStore.getState().settings[k] }),
            })),
          ]
        : []),
    ];
    // Rebuilt each time the palette opens, so the On/Off words match the current settings.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [useWs, useStore, mode]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 's' && e.shiftKey) {
        e.preventDefault();
        void useWs.getState().saveAll();
        return;
      }
      const next: Mode | null = k === 'p' && e.shiftKey ? 'commands' : k === 'g' && !e.shiftKey ? 'line' : null;
      if (!next) return;
      e.preventDefault();
      e.stopPropagation();
      if (next === 'line' && !useWs.getState().file) return;
      setQuery('');
      setSel(0);
      setMode(next);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [useWs]);

  useEffect(() => {
    if (mode) requestAnimationFrame(() => input.current?.focus());
  }, [mode]);

  const shown = useMemo(
    () =>
      commands
        .map((c) => ({ c, s: fuzzyScore(c.label, query) }))
        .filter((x) => x.s >= 0)
        .sort((a, b) => b.s - a.s)
        .map((x) => x.c),
    [commands, query],
  );

  if (!mode) return null;
  const close = () => setMode(null);
  const idx = Math.min(sel, Math.max(0, shown.length - 1));
  const goLine = () => {
    const n = Number.parseInt(query, 10);
    const f = useWs.getState().file;
    close();
    if (f && Number.isFinite(n) && n > 0) void useWs.getState().openAt(f.path, n);
  };
  const choose = (c: Command | undefined) => {
    if (!c) return;
    close();
    // Let the palette unmount first so a command that opens another overlay is not fighting it for focus.
    setTimeout(c.run, 0);
  };

  return (
    <div className="finder-backdrop" onMouseDown={close}>
      <div className="finder" role="dialog" aria-label={mode === 'commands' ? 'Command palette' : 'Go to line'} onMouseDown={(e) => e.stopPropagation()}>
        <div className="finder-bar">
          <input
            ref={input}
            className="finder-input"
            aria-label={mode === 'commands' ? 'Command' : 'Line number'}
            placeholder={mode === 'commands' ? 'Type a command' : 'Line number'}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSel(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                close();
              } else if (e.key === 'Enter') {
                e.preventDefault();
                if (mode === 'line') goLine();
                else choose(shown[idx]);
              } else if (mode === 'commands' && e.key === 'ArrowDown') {
                e.preventDefault();
                setSel(Math.min(idx + 1, shown.length - 1));
              } else if (mode === 'commands' && e.key === 'ArrowUp') {
                e.preventDefault();
                setSel(Math.max(idx - 1, 0));
              }
            }}
          />
        </div>
        {mode === 'commands' && (
          <ul className="finder-list" role="listbox" aria-label="Commands">
            {shown.map((c, i) => (
              <li key={c.id} role="option" aria-selected={i === idx} className="finder-item" onMouseMove={() => setSel(i)} onClick={() => choose(c)}>
                <span className="finder-name">{c.label}</span>
                <span className="finder-sub">{c.hint ?? ''}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
