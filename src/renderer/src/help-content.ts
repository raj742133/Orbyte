// The in-app guide (Help: F1, the ? side tab or rail button, or "help" in the command bar). Plain typed data, so the
// guide is searchable and testable, and the keyboard table is generated from app-shortcuts.ts instead of copied.
// Keep every claim here true to the app: if a flow changes, change its section.
import { SHORTCUTS, type ShortcutGroup } from './app-shortcuts';

export type HelpBlock =
  | { kind: 'p'; text: string }
  | { kind: 'steps'; items: readonly string[] }
  | { kind: 'list'; items: readonly string[] }
  | { kind: 'terms'; items: readonly (readonly [string, string])[] }
  | { kind: 'note'; tone: 'info' | 'safety'; text: string }
  | { kind: 'shortcuts' };

export interface HelpSection {
  id: string;
  title: string;
  /** An icon name from icons.tsx (a string here so tests can load this module without JSX). */
  icon: string;
  /** One line under the title and in the contents list. */
  lead: string;
  blocks: readonly HelpBlock[];
  /** Extra words people search with ("login", "keys"). */
  keywords?: readonly string[];
}

export const HELP_SECTIONS: readonly HelpSection[] = [
  {
    id: 'start',
    title: 'Getting started',
    icon: 'rocket',
    lead: 'Install an agent, open a folder, connect, sign in.',
    keywords: ['setup', 'first run', 'open folder', 'login', 'connect', 'install', 'tour', 'onboarding', 'not installed'],
    blocks: [
      {
        kind: 'steps',
        items: [
          'Install an agent if you have none: Help > Set Up Agents (or Settings > Agents) shows whether Claude Code and the Antigravity CLI are installed and signed in, with the official install command to copy and a Check again button. Orbyte never runs an installer.',
          'Open a folder: File > Open Folder, the Open folder button in the Explorer, or the folder icon at the top of the Agent sidebar. Each open folder is a project.',
          'Connect an agent: in the Assistant, pick Claude Code or Antigravity and choose Connect. Both run as command-line tools on this computer.',
          'Sign in: Sign in opens the Terminal and runs `claude auth login` (Claude Code) or `agy` (Antigravity). The sign-in happens in your browser and belongs to that tool; Orbyte never reads it.',
          'Ask for a change in the composer and press Enter. Each change comes back as a patch you review before it is written.',
        ],
      },
      { kind: 'note', tone: 'info', text: 'Nothing works on a project until a folder is open: the agent always works inside a folder. If no agent can run a message (none connected, not installed or not signed in), Send shows a card saying what to do and keeps your message.' },
      { kind: 'p', text: 'The welcome tour (theme, folder, agents, layouts) opens on first start and again from Help > Welcome Tour.' },
    ],
  },
  {
    id: 'layouts',
    title: 'Layouts: IDE and Agent',
    icon: 'sidebar',
    lead: 'Two ways to arrange the same tools. Ctrl+Alt+L switches.',
    keywords: ['layout', 'ide', 'agent', 'chat', 'side pane', 'full width', 'design', 'theme', 'more'],
    blocks: [
      {
        kind: 'terms',
        items: [
          ['IDE', 'Explorer on the left, editor and terminal in the middle, the Assistant docked on the right; two icons in the title bar (Ctrl+B, Ctrl+Alt+B) hide each side. The dock (Alt+1…8) has Code, Assistant, Terminal, Board, Browser, Notes, Extensions and Missions; Source Control, Changes, Skills, Editor and Help are under More (⋯). Search in files (Ctrl+Shift+F) is the search button in the Explorer. Projects are tabs.'],
          ['Agent', 'The conversation in the middle, a sidebar of projects and chats on the left, and one side pane on the right: Code (with the terminal under the editor), Board, Browser, Notes and Extensions as tabs; Changes & Git, Skills, Missions and Help under More (⋯). Menus, shortcuts and the command bar open these panes here and never switch layouts. Click the open tab again, or ×, to close the pane; Full width gives it the whole window.'],
        ],
      },
      { kind: 'p', text: 'The choice applies to every project and is kept between sessions. Light, dark or system, and the accent are in Settings > Appearance.' },
    ],
  },
  {
    id: 'panels',
    title: 'Panels',
    icon: 'layers',
    lead: 'What each tab and side pane does.',
    keywords: ['code', 'board', 'draw', 'browser', 'notes', 'today', 'to-dos', 'todo', 'notion', 'changes', 'skills', 'missions', 'explorer', 'terminal'],
    blocks: [
      {
        kind: 'terms',
        items: [
          ['Code', 'Agent layout: the file tree and the editor side by side in the side pane, with tabs, change markers in the gutter and Review in editor. The tree can be hidden; Full width gives the editor the window. Open files are remembered per project.'],
          ['Board', 'Excalidraw boards saved as .excalidraw files in the project’s drawings/ folder, so they are versioned with the code. A .excalidraw file opened in the editor shows as a board too.'],
          ['Browser', 'A normal browser for your own use. Tabs sit in the slim strip on the right (hover for the title, × to close, the lock for a private tab). The ⋯ menu picks the profile for new tabs and clears browsing data. The globe/chip toggle in the address row switches to Live Chrome, a separate throw-away Chrome for testing local apps.'],
          ['Notes', 'Four tabs over the project’s own files: Notes (NOTES.md), Today (a daily planner), To-dos (TODO.md) and Notion (optional sync of TODO.md with a Notion database you link).'],
          ['Changes & Git', 'Changes is the session view: environment (folder, branch, instructions, memory), the context sent, outputs, the files a chat changed with per-change revert, and background tasks. In the Agent layout its Git tab is Source Control: branch, commit, push and pull, publish and history.'],
          ['Skills', 'Install, enable and disable skills for the agents, and see the Claude Code configuration (instructions, commands, agents) the project uses. Claude Code plugins can be turned on or off as a whole (enabledPlugins) and single skills hidden (skillOverrides) in ~/.claude/settings.json, after a confirm and with a backup.'],
          ['Missions', 'Mission Control: one agent at a time, each step in its own git worktree, merged only when you say yes; Proof Mode beside it runs your checks on the result.'],
          ['Explorer, Source Control, Terminal', 'IDE layout. Source Control stages, commits and drafts messages; the terminal is a real shell (Ctrl+` shows or hides it, in the Agent layout too).'],
        ],
      },
    ],
  },
  {
    id: 'agents',
    title: 'Agents, Auto routing and hand-off',
    icon: 'bot',
    lead: 'Claude Code and Antigravity in one chat.',
    keywords: ['provider', 'claude', 'antigravity', 'agy', 'gemini', 'auto', 'route', 'switch', 'model', 'effort', 'handoff'],
    blocks: [
      { kind: 'p', text: 'The switch at the top of the composer picks the agent for the next message. Switching mid-chat keeps the conversation: the next agent receives a hand-off of what happened so far, and the message notes “includes a handoff” under Context sent.' },
      { kind: 'p', text: 'Auto (the chip next to the switch) sends turns whose files are all frontend (for example *.tsx, *.css, *.html, src/renderer/**) to Antigravity and keeps planning and mixed turns on Claude Code. It needs both agents connected; if Antigravity is not installed or signed in every turn stays on Claude Code and a note says so, and without Claude Code Auto is off. Choosing an agent yourself turns it off for that chat. Each answer shows which agent and model replied, and why when Auto decided.' },
      { kind: 'list', items: ['Model and effort: the model pill and Options in the composer toolbar, per run.', 'If Antigravity fails a turn, Retry on Claude Code is offered; nothing is retried by itself.', 'Usage limits (Agent sidebar footer) are opt-in and read from each tool’s own report.'] },
    ],
  },
  {
    id: 'review',
    title: 'Reviewing changes',
    icon: 'fileCode',
    lead: 'Every change waits for you, in the chat or in the editor.',
    keywords: ['patch', 'diff', 'approve', 'reject', 'review in editor', 'undo', 'revert', 'terminal', 'ide bridge'],
    blocks: [
      {
        kind: 'steps',
        items: [
          'A proposed change appears as a card in the chat: Approve and write, or Reject. Untick single changes to write only the rest.',
          'Review in editor opens it as a side-by-side diff in the editor (the Code side pane in the Agent layout), with a checkbox per change and Approve or Reject in its header.',
          'Undo this run reverts a chat’s applied changes, newest first; files you edited since are left alone. Changes also offers per-change revert.',
        ],
      },
      { kind: 'p', text: 'Claude Code started in an Orbyte terminal connects to the editor: its edit proposals open in the same review, Ctrl+Alt+K in the editor mentions the file (and selected lines) in that session, and the open file and selection follow the editor.' },
      { kind: 'p', text: 'Ctrl+L in the editor puts the selected lines into the chat prompt as @path#L1-5.' },
    ],
  },
  {
    id: 'boards',
    title: 'Boards',
    icon: 'board',
    lead: 'Sketch with Excalidraw next to the code.',
    keywords: ['excalidraw', 'whiteboard', 'drawing', 'diagram'],
    blocks: [
      { kind: 'p', text: 'Open Board from the rail (IDE) or the Board side tab (Agent). New board creates a file in drawings/; it saves through the same changed-on-disk check as the editor, so an edit made elsewhere is never silently overwritten. Export, the library and the canvas background are in the board’s own menu.' },
    ],
  },
  {
    id: 'projects',
    title: 'Projects and chats',
    icon: 'folder',
    lead: 'Several folders open at once, each with its own chats.',
    keywords: ['project', 'switch project', 'group', 'rename', 'fork', 'past chats', 'sidebar'],
    blocks: [
      {
        kind: 'list',
        items: [
          'Ctrl+1…9 switches to the project at that place in the sidebar (Agent) or the tab strip (IDE); the hint is shown next to each. Ctrl+Tab and Ctrl+Shift+Tab cycle.',
          'In the Agent sidebar, + starts a chat in that project and ⋯ renames it, colours it, moves it to a group or removes it. Drag projects and chats to reorder.',
          'The header buttons open a folder, add a group, collapse or expand everything and refresh the chat lists.',
          'Fork starts a new chat with a copy of a conversation; forks are listed under their parent with a fork icon, and the parent shows how many it has. Ctrl+W closes a chat but keeps it in Past chats (Ctrl+Y).',
        ],
      },
    ],
  },
  {
    id: 'voice',
    title: 'Command bar and voice commands',
    icon: 'sparkles',
    lead: 'Type or say what you want; ask where things are.',
    keywords: ['command bar', 'voice', 'talk', 'speak', 'microphone', 'hold to talk', 'question', 'ask', 'pointer', 'where is', 'confirm', 'yes', 'no', 'notion', 'planner'],
    blocks: [
      {
        kind: 'steps',
        items: [
          'Alt+Space opens the command bar. Type a command (“open api”, “go to board”, “add to-do write release notes”, “run npm test”) or a question about Orbyte (“which session needs me”, “where is the board”, “what’s running”, “how do I fork a chat”).',
          'Hold Ctrl+Alt+Space and talk; let go to run what you said through the same command bar. Esc, or the shortcut again while it transcribes, cancels. The keys are in Settings > Voice commands; View > Voice commands turns it off.',
          'Answers appear in the command bar, never spoken aloud. When an answer is about a part of the window, a ring and an arrow point at it for a few seconds; Show me again repeats it.',
          'Anything that changes something (typing into a chat prompt, writing TODO.md, running a command, adding to Notion) shows the plan with Yes and No first: Enter or a spoken “yes” runs it, Esc or “no” drops it. Nothing runs without a yes.',
          'Notion: “add buy milk to Notion”, “add to my Notion planner for today: call the bank” or “note in Notion: ideas for the launch” adds one new item to the database this project links in Notes > Notion; “planner” or “today” also sets its date column to today. The plan names the database and the text first. If Notion is not connected the bar says so and offers Open Notion settings; the integration secret is only ever entered there.',
        ],
      },
      { kind: 'note', tone: 'info', text: 'Speech is recognised on this computer with the same on-device model as dictation; nothing you say leaves the app. If the model is not installed, the bar offers the one-time download and asks first. If the microphone is blocked, turn it on in Windows Settings > Privacy & security > Microphone. Typing always works.' },
      { kind: 'p', text: 'Agents can point too: Claude Code has a point_at tool, and Antigravity writes a short marker that Orbyte turns into the same ring, only for the project on screen.' },
    ],
  },
  {
    id: 'keys',
    title: 'Keyboard shortcuts',
    icon: 'key',
    lead: 'Generated from the app’s own shortcut table.',
    keywords: ['shortcut', 'keys', 'hotkey', 'keyboard'],
    blocks: [{ kind: 'shortcuts' }],
  },
  {
    id: 'privacy',
    title: 'Privacy and safety',
    icon: 'shield',
    lead: 'What leaves this computer, and what always asks first.',
    keywords: ['privacy', 'security', 'data', 'sent', 'approval', 'autonomous', 'ask first', 'network', 'credentials'],
    blocks: [
      {
        kind: 'terms',
        items: [
          ['What is sent', 'Your message, the context listed under “Context sent” on each answer (for example the open file when Include open file is on, and attachments), go to the agent you picked. The agents are the Claude Code and Antigravity tools on this computer, with their own accounts.'],
          ['What is not', 'Browser pages never reach an agent: no tool can read them. Orbyte does not read the agents’ sign-ins. Dictation runs on this computer. Usage limits are only read if you turn them on.'],
          ['Ask first', 'Every change waits for your approval. This is the default.'],
          ['Autonomous', 'Safe file changes inside the project apply by themselves within limits; sensitive files, commands and network access still ask.'],
        ],
      },
      { kind: 'note', tone: 'safety', text: 'Approving a change does not approve commands, network access, credentials or publishing: each of those asks separately. A mission worktree isolates changes for review; it is not a sandbox.' },
    ],
  },
];

/** The shortcut table, grouped, straight from app-shortcuts.ts. */
export function shortcutGroups(): { group: ShortcutGroup; rows: { keys: string; does: string }[] }[] {
  const order: ShortcutGroup[] = ['App', 'Panes and layout', 'Editor and files', 'Terminal'];
  return order.map((group) => ({ group, rows: SHORTCUTS.filter((s) => s.group === group).map(({ keys, does }) => ({ keys, does })) })).filter((g) => g.rows.length > 0);
}

/** All searchable text of a section, lower-cased. */
export function sectionText(s: HelpSection): string {
  const parts: string[] = [s.title, s.lead, ...(s.keywords ?? [])];
  for (const b of s.blocks) {
    if (b.kind === 'p' || b.kind === 'note') parts.push(b.text);
    else if (b.kind === 'steps' || b.kind === 'list') parts.push(...b.items);
    else if (b.kind === 'terms') for (const [t, d] of b.items) parts.push(t, d);
    else for (const r of SHORTCUTS) parts.push(r.keys, r.does);
  }
  return parts.join('\n').toLowerCase();
}

/** Sections matching every word of the query (all sections for an empty query). */
export function searchHelp(query: string, sections: readonly HelpSection[] = HELP_SECTIONS): HelpSection[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...sections];
  return sections.filter((s) => {
    const text = sectionText(s);
    return words.every((w) => text.includes(w));
  });
}
