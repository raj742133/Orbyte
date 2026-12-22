// App-wide keyboard shortcuts. Pure matcher so the key table can be unit tested; main.tsx runs the actions.
// Ctrl on Windows/Linux, Cmd on macOS. Keys a shell needs (Ctrl+B, Ctrl+N) are left to the terminal when it has focus.
export type ShortcutAction =
  | { kind: 'project'; index: number }
  | { kind: 'cycle-project'; dir: 1 | -1 }
  | { kind: 'new-chat' }
  | { kind: 'new-shell' }
  | { kind: 'step-chat'; dir: 1 | -1 }
  | { kind: 'cycle-pane'; dir: 1 | -1 }
  | { kind: 'toggle-sidebar' }
  | { kind: 'pane'; index: number }
  | { kind: 'close-chat' }
  | { kind: 'past-chats' }
  | { kind: 'settings' }
  | { kind: 'help' };

export interface KeyLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

export function matchShortcut(e: KeyLike, opts: { mac: boolean; inTerminal: boolean; inEditor: boolean; inChat?: boolean }): ShortcutAction | null {
  // Ctrl+Tab / Ctrl+Shift+Tab: next / previous project. The real Ctrl key on every platform (Cmd+Tab belongs to macOS).
  // Nothing in the editor, terminal or chat uses it; a browser page handles its own Ctrl+Tab in the main process.
  if (e.key === 'Tab' && e.ctrlKey && !e.metaKey && !e.altKey) return { kind: 'cycle-project', dir: e.shiftKey ? -1 : 1 };
  const mod = opts.mac ? e.metaKey : e.ctrlKey;
  const other = opts.mac ? e.ctrlKey : e.metaKey;
  if (other) return null;
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  // F1: the in-app guide. The code editor keeps F1 for its own command list while it has focus.
  if (k === 'F1' && !mod && !e.altKey && !e.shiftKey && !opts.inEditor) return { kind: 'help' };
  // F6 / Shift+F6: move focus between panes (the usual Windows pane cycle).
  if (k === 'F6' && !mod && !e.altKey) return { kind: 'cycle-pane', dir: e.shiftKey ? -1 : 1 };
  // Alt+1..9: jump to a pane in rail order.
  if (e.altKey && !mod && !e.shiftKey && /^[1-9]$/.test(k)) return { kind: 'pane', index: Number(k) - 1 };
  if (!mod) return null;
  if (!e.altKey && !e.shiftKey && /^[1-9]$/.test(k)) return { kind: 'project', index: Number(k) - 1 };
  // Next / previous chat: Ctrl+Alt+Down / Up. The editor keeps them (add cursor above/below).
  if (e.altKey && !e.shiftKey && (k === 'ArrowDown' || k === 'ArrowUp') && !opts.inEditor) return { kind: 'step-chat', dir: k === 'ArrowDown' ? 1 : -1 };
  if (e.altKey) return null;
  // Ctrl+,: Settings, from anywhere (no shell or editor uses it).
  if (k === ',' && !e.shiftKey) return { kind: 'settings' };
  if (k === 'n' && e.shiftKey) return { kind: 'new-shell' };
  if (k === 'n' && !e.shiftKey && !opts.inTerminal) return { kind: 'new-chat' };
  // Ctrl+W closes the open chat but keeps it (only while the chat has focus; elsewhere it still closes the editor tab).
  if (k === 'w' && !e.shiftKey && opts.inChat) return { kind: 'close-chat' };
  // Ctrl+Y: past chats. The editor keeps it as Redo.
  if (k === 'y' && !e.shiftKey && !opts.inTerminal && !opts.inEditor) return { kind: 'past-chats' };
  if (k === 'b' && !e.shiftKey && !opts.inTerminal && !opts.inEditor) return { kind: 'toggle-sidebar' };
  return null;
}

export const NEW_SHELL_EVENT = 'orbyte:new-shell';
export const STEP_CHAT_EVENT = 'orbyte:step-chat';
export const GO_PANE_EVENT = 'orbyte:go-pane';
/** Switch the Notes area to one of its tabs (detail: { tab }); NotesArea also remembers it under NOTES_TAB_KEY. */
export const NOTES_TAB_EVENT = 'orbyte:notes-tab';
export const NOTES_TAB_KEY = 'orbyte:notes-tab';
export const SIDEBAR_KEY = 'orbyte:sidebar-hidden';

/** The shortcut hint for project n (1-based) on this platform: "Ctrl+1", or "⌘1" on macOS. */
export const projectKeyHint = (n: number, mac: boolean): string => (mac ? `⌘${n}` : `Ctrl+${n}`);
export const isMacPlatform = (): boolean => typeof navigator !== 'undefined' && navigator.platform.toLowerCase().includes('mac');

export type ShortcutGroup = 'App' | 'Panes and layout' | 'Editor and files' | 'Terminal';
export interface Shortcut {
  keys: string;
  does: string;
  group: ShortcutGroup;
}

/**
 * Every shortcut, grouped. The Help guide renders this table and the Welcome screen shows the App group, so a key
 * changed here changes everywhere. Keep it in step with matchShortcut above and the handlers it names.
 */
export const SHORTCUTS: readonly Shortcut[] = [
  { keys: 'Ctrl+1…9', does: 'Switch to project 1–9, in the order the sidebar (Agent) or the project tabs (IDE) list them', group: 'App' },
  { keys: 'Ctrl+Tab / Ctrl+Shift+Tab', does: 'Next / previous project', group: 'App' },
  { keys: 'Ctrl+,', does: 'Settings', group: 'App' },
  { keys: 'Ctrl+N', does: 'New chat', group: 'App' },
  { keys: 'Ctrl+Alt+↓ / ↑', does: 'Next / previous chat', group: 'App' },
  { keys: 'Ctrl+W (in a chat)', does: 'Close the chat, keep it in Past chats', group: 'App' },
  { keys: 'Ctrl+Y', does: 'Past chats', group: 'App' },
  { keys: 'Ctrl+B', does: 'Show or hide the chat sidebar (Agent layout)', group: 'App' },
  { keys: 'Alt+Space', does: 'Command bar (type what you want in plain words, or ask about Orbyte)', group: 'App' },
  { keys: 'Hold Ctrl+Alt+Space', does: 'Voice command: talk while holding, let go to run (Esc cancels; change the keys in Settings > Voice commands)', group: 'App' },
  { keys: 'F1', does: 'Help (this guide)', group: 'App' },
  { keys: 'Ctrl+Alt+L', does: 'Switch between the IDE and Agent layouts', group: 'Panes and layout' },
  { keys: 'Ctrl+B', does: 'Hide or show the Explorer (IDE layout)', group: 'Panes and layout' },
  { keys: 'Ctrl+Alt+B', does: 'Hide or show the Assistant (IDE layout)', group: 'Panes and layout' },
  { keys: 'Alt+1…8', does: 'Jump to a view (dock order: Code, Assistant, Terminal, Board, Browser, Notes, Extensions, Missions)', group: 'Panes and layout' },
  { keys: 'F6 / Shift+F6', does: 'Next / previous pane', group: 'Panes and layout' },
  { keys: 'Ctrl+`', does: 'Show or hide the terminal (in the Agent layout: under the editor in the Code pane)', group: 'Panes and layout' },
  { keys: 'Ctrl+P', does: 'Go to file', group: 'Editor and files' },
  { keys: 'Ctrl+Shift+F', does: 'Find in files', group: 'Editor and files' },
  { keys: 'Ctrl+Shift+P', does: 'Command palette', group: 'Editor and files' },
  { keys: 'Ctrl+G', does: 'Go to line', group: 'Editor and files' },
  { keys: 'Ctrl+S / Ctrl+Shift+S', does: 'Save / save all', group: 'Editor and files' },
  { keys: 'Alt+Z (editor)', does: 'Turn word wrap on or off', group: 'Editor and files' },
  { keys: 'Ctrl+Shift+T (editor)', does: 'Reopen the last closed tab', group: 'Editor and files' },
  { keys: 'Ctrl+L (editor)', does: 'Put the selected lines into the chat prompt as @file#L1-5', group: 'Editor and files' },
  { keys: 'Ctrl+Alt+K (editor)', does: 'Mention the file in the connected Claude Code terminal session', group: 'Editor and files' },
  { keys: 'F1 (editor)', does: 'The editor’s own command list', group: 'Editor and files' },
  { keys: 'Ctrl+Shift+N', does: 'New terminal', group: 'Terminal' },
  { keys: 'Ctrl+F (terminal)', does: 'Find in terminal', group: 'Terminal' },
  { keys: 'Ctrl+Shift+K (terminal)', does: 'Clear terminal', group: 'Terminal' },
  { keys: 'Ctrl+= / Ctrl+- / Ctrl+0 (terminal)', does: 'Terminal font size', group: 'Terminal' },
];

/** Compact [keys, description] list for the Welcome screen and the command palette. */
export const SHORTCUT_HELP: ReadonlyArray<[string, string]> = SHORTCUTS.filter((s) => s.group === 'App' || s.group === 'Terminal').map((s) => [s.keys, s.does]);
