// Answers to questions about Orbyte itself, for the command bar ("which session needs me", "where is the board", "how do
// I fork a chat", "what's running", "where are my to-dos"). Deterministic and local: fixed patterns over live app state
// (the same chat lists the status line uses, open projects, running agents and terminals) and the Help guide's own text.
// No model call, no network. Chat titles are user/model text and only ever end up in the answer as plain text.
import { HELP_SECTIONS, type HelpSection } from './help-content';
import type { PointRequest, PointTarget } from '../../shared/schemas/point';
import type { LineItem } from './status-line';

export interface AnswerProject {
  id: string;
  label: string;
  /** Running agent runs and open terminals in that project. */
  agents: number;
  terminals: number;
}
export interface AppSnapshot {
  layout: 'ide' | 'chat';
  current: AnswerProject | null;
  projects: readonly AnswerProject[];
  /** Status-line items: chats working, waiting for you, or finished since last seen. */
  line: readonly LineItem[];
  voiceOn: boolean;
  voiceKey: string;
}
export interface Answer {
  text: string;
  point?: PointRequest;
  /** Help section the answer came from, so the bar can offer "Open Help". */
  section?: string;
}

const norm = (s: string) => s.toLowerCase().replace(/[’']/g, "'").replace(/[^a-z0-9' -]+/g, ' ').replace(/\s+/g, ' ').trim();
const quote = (s: string) => `“${s.length > 60 ? `${s.slice(0, 59)}…` : s}”`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const list = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

/** Places people ask about, the words that name them, and where they are in each layout. */
interface Place {
  target: PointTarget;
  words: RegExp;
  name: string;
  ide: string;
  agent: string;
}
const PLACES: readonly Place[] = [
  { target: 'notes-tab', words: /\b(to-?dos?|todo ?list|task ?list|my tasks)\b/, name: 'Your to-dos', ide: 'are in Notes > To-dos (the Notes button in the dock, Alt+6). They are the TODO.md file in the project.', agent: 'are in Notes > To-dos (the Notes tab in the top bar). They are the TODO.md file in the project.' },
  { target: 'board-tab', words: /\b(boards?|whiteboard|drawings?|excalidraw|diagrams?)\b/, name: 'The Board', ide: 'is the Board button in the dock (Alt+4). Boards are .excalidraw files in drawings/.', agent: 'is the Board tab in the top bar. Boards are .excalidraw files in drawings/.' },
  { target: 'browser-tab', words: /\b(browser|web ?pages?|internet)\b/, name: 'The Browser', ide: 'is the Browser button in the dock (Alt+5).', agent: 'is the Browser tab in the top bar.' },
  { target: 'notes-tab', words: /\b(notes?|today|planner|notion)\b/, name: 'Notes', ide: 'is the Notes button in the dock (Alt+6): Notes, Today, To-dos and Notion.', agent: 'is the Notes tab in the top bar: Notes, Today, To-dos and Notion.' },
  { target: 'terminal-button', words: /\b(terminals?|shell|console|command line)\b/, name: 'The Terminal', ide: 'is the Terminal button in the dock (Ctrl+` shows or hides it).', agent: 'is under the editor in the Code tab; the terminal button at the top of the Code pane (or Ctrl+`) shows or hides it.' },
  { target: 'source-control', words: /\b(git|source control|commits?|branch(?:es)?|push|pull)\b/, name: 'Source control', ide: 'is under More (⋯) in the dock.', agent: 'is the Git tab inside Changes & Git (in the top bar).' },
  { target: 'changes-tab', words: /\b(changes|diffs?|what changed|revert)\b/, name: 'Changes', ide: 'is under More (⋯) in the dock: what each chat changed, with per-change revert.', agent: 'is the Changes & Git tab in the top bar: what each chat changed, with per-change revert.' },
  { target: 'settings-button', words: /\b(settings|preferences|options|theme|dark mode|light mode)\b/, name: 'Settings', ide: 'is the gear at the end of the dock.', agent: 'is the gear in the top bar.' },
  { target: 'skills-tab', words: /\bskills?\b/, name: 'Skills', ide: 'is under More (⋯) in the dock.', agent: 'is under More (⋯) in the top bar.' },
  { target: 'missions-tab', words: /\bmissions?|mission control\b/, name: 'Missions', ide: 'is the Missions button in the dock (Alt+8).', agent: 'is under More (⋯) in the top bar.' },
  { target: 'help-tab', words: /\b(help|guide|docs|shortcuts?)\b/, name: 'Help', ide: 'is under More (⋯) in the dock, or press F1.', agent: 'is under More (⋯) in the top bar, or press F1.' },
  { target: 'status-line', words: /\b(status ?(?:line|bar)|sessions? bar)\b/, name: 'The session status line', ide: 'runs along the bottom of the window: chats working, waiting for you, or done.', agent: 'runs along the bottom of the window: chats working, waiting for you, or done.' },
  { target: 'layout-toggle', words: /\b(layouts?|ide (?:layout|mode)|agent (?:layout|mode))\b/, name: 'The layout switch', ide: 'is IDE | Agent in the top bar (Ctrl+Alt+L).', agent: 'is IDE | Agent in the top bar (Ctrl+Alt+L).' },
  { target: 'sidebar', words: /\b(sidebar|chats? list|my chats|projects? list)\b/, name: 'Your chats', ide: 'are in the Assistant: the history button lists them, and projects are the tabs at the top.', agent: 'are in the sidebar, under each project.' },
  { target: 'composer', words: /\b(composer|message box|prompt box|where (?:do )?i (?:type|write))\b/, name: 'The message box', ide: 'is at the bottom of the Assistant.', agent: 'is at the bottom of the conversation.' },
  { target: 'code-tab', words: /\b(code|editor|files?|file tree|explorer)\b/, name: 'Code', ide: 'is the first button in the dock (Alt+1): the file tree with the editor beside it.', agent: 'is the Code tab in the top bar: the file tree and the editor.' },
  { target: 'menu-bar', words: /\b(menus?|view menu|file menu)\b/, name: 'The menus', ide: 'are File, Edit, View and Help next to the Orbyte name at the top left.', agent: 'are File, Edit, View and Help next to the Orbyte name at the top left.' },
];

const WHERE = /^(?:where(?:'s| is| are| do i find| can i find| do i see)?|how do i (?:find|open|get to|see)|which (?:button|tab) (?:is|opens|shows)|show me where|find)\b/;
const NEEDS_ME = /\b(needs? (?:me|my|you|attention|approval|input)|waiting (?:for|on) (?:me|my|you|approval)|my attention|need my|blocked on me|to approve|awaiting)\b/;
const RUNNING = /\b(what'?s|what is|whats|which|anything|is anything|are any|any)\b.{0,30}\b(running|working|busy|going on|in progress|active)\b|^(running|busy)\b|\brunning agents?\b/;
const QUESTION = /^(how|what|where|why|which|who|can|could|is|are|does|do|when|should)\b/;
const STOP = new Set(['how', 'what', 'where', 'why', 'which', 'who', 'can', 'could', 'does', 'do', 'when', 'should', 'the', 'a', 'an', 'is', 'are', 'i', 'my', 'me', 'to', 'in', 'of', 'on', 'it', 'this', 'that', 'and', 'or', 'with', 'for', 'orbyte', 'you', 'get', 'use', 'make', 'way', 'there', 'be']);

/** Every sentence-sized piece of the Help guide, with its section. */
export function helpSnippets(sections: readonly HelpSection[] = HELP_SECTIONS): { section: HelpSection; text: string }[] {
  const out: { section: HelpSection; text: string }[] = [];
  for (const s of sections) {
    for (const b of s.blocks) {
      if (b.kind === 'p' || b.kind === 'note') out.push({ section: s, text: b.text });
      else if (b.kind === 'steps' || b.kind === 'list') for (const t of b.items) out.push({ section: s, text: t });
      else if (b.kind === 'terms') for (const [t, d] of b.items) out.push({ section: s, text: `${t}: ${d}` });
    }
  }
  return out;
}

/** The Help sentence that best answers a "how do I…" question: most of its content words, then the shortest. */
export function bestHelpSnippet(question: string, sections: readonly HelpSection[] = HELP_SECTIONS): { section: HelpSection; text: string } | null {
  const words = norm(question)
    .split(' ')
    .filter((w) => w.length > 2 && !STOP.has(w))
    .map((w) => w.replace(/(?:ing|es|s)$/, ''))
    .filter((w) => w.length > 2);
  if (!words.length) return null;
  let best: { section: HelpSection; text: string; score: number } | null = null;
  for (const sn of helpSnippets(sections)) {
    const t = sn.text.toLowerCase();
    const score = words.reduce((n, w) => n + (t.includes(w) ? 1 : 0), 0) + ((sn.section.keywords ?? []).some((k) => words.some((w) => k.includes(w))) ? 0.5 : 0);
    if (score < 1) continue;
    if (!best || score > best.score || (score === best.score && sn.text.length < best.text.length)) best = { ...sn, score };
  }
  return best && best.score >= Math.min(2, words.length) ? { section: best.section, text: best.text } : null;
}

function needsMe(s: AppSnapshot): Answer {
  const waiting = s.line.filter((i) => i.state === 'waiting');
  if (waiting.length) {
    const first = waiting[0]!;
    const names = waiting.slice(0, 3).map((i) => `${quote(i.title)} in ${i.project}`);
    return {
      text: `${waiting.length === 1 ? 'One chat needs you' : `${waiting.length} chats need you`}: ${list(names)}${waiting.length > 3 ? ' and more' : ''}, waiting for your approval. Ctrl+Alt+A opens the next one.`,
      point: { target: `session:${first.taskId}`, label: 'Needs you' },
    };
  }
  const finished = s.line.filter((i) => i.state === 'done' || i.state === 'failed');
  if (finished.length) {
    const first = finished[0]!;
    return {
      text: `Nothing is waiting for your approval. ${finished.length === 1 ? 'One chat finished' : `${finished.length} chats finished`} since you last looked: ${list(finished.slice(0, 3).map((i) => `${quote(i.title)} in ${i.project}${i.state === 'failed' ? ' (failed)' : ''}`))}.`,
      point: { target: `session:${first.taskId}`, label: first.state === 'failed' ? 'Failed' : 'Done' },
    };
  }
  return { text: 'Nothing needs you right now. Chats that wait for your approval show here and in the status line at the bottom.', point: { target: 'status-line' } };
}

function running(s: AppSnapshot): Answer {
  const working = s.line.filter((i) => i.state === 'working');
  const parts: string[] = [];
  if (working.length) parts.push(`${working.length === 1 ? 'One chat is working' : `${working.length} chats are working`}: ${list(working.slice(0, 3).map((i) => `${quote(i.title)} in ${i.project}`))}${working.length > 3 ? ' and more' : ''}.`);
  const terms = s.projects.filter((p) => p.terminals > 0);
  if (terms.length) parts.push(`Terminals open: ${list(terms.map((p) => `${p.terminals} in ${p.label}`))}.`);
  const otherAgents = s.projects.filter((p) => p.agents > 0 && !working.some((w) => w.projectId === p.id));
  if (otherAgents.length) parts.push(`Agent runs also active in ${list(otherAgents.map((p) => p.label))} (for example a mission or a memory draft).`);
  if (!parts.length) return { text: 'Nothing is running right now: no chat is working and no terminal is open.', point: { target: 'status-line' } };
  return { text: parts.join(' '), point: working.length ? { target: `session:${working[0]!.taskId}`, label: 'Working' } : { target: 'status-line' } };
}

/** Answer an app question, or null when the text is not one this knows (the command bar then says so). */
export function answerAppQuestion(input: string, s: AppSnapshot): Answer | null {
  const q = norm(input.replace(/\?+\s*$/, ''));
  if (!q) return null;
  if (NEEDS_ME.test(q)) return needsMe(s);
  if (RUNNING.test(q)) return running(s);
  if (/^(?:which|what) projects?\b|\bprojects? (?:are )?open\b|\bwhich project am i\b|\bwhere am i\b/.test(q)) {
    const names = s.projects.map((p) => p.label);
    return { text: `${s.current ? `You are in ${s.current.label}. ` : ''}${names.length ? `Open projects: ${list(names)}.` : 'No project is open.'} Ctrl+1…9 switches between them.`, point: { target: s.layout === 'chat' ? 'sidebar' : 'project-tabs' } };
  }
  if (/\bfork\b/.test(q)) {
    return {
      text:
        s.layout === 'chat'
          ? 'Hover a chat in the sidebar and choose Fork (the branch icon): a new chat starts with a copy of that conversation. To fork from one message, hover the message and choose Fork from here.'
          : 'Open the chat history in the Assistant and choose Fork on a chat, or hover a message and choose Fork from here: a new chat starts with a copy of the conversation up to there.',
      point: { target: s.layout === 'chat' ? 'sidebar' : 'assistant', label: 'Fork is on each chat' },
      section: 'projects',
    };
  }
  if (/\b(voice|talk|speak|microphone|hold to talk|dictat)/.test(q) && QUESTION.test(q)) {
    return {
      text: s.voiceOn
        ? `Hold ${s.voiceKey} and say a command or a question; let go to run it. Esc cancels. Anything that changes something asks Yes or No first. Speech is recognised on this computer. Dictation in the message box is the microphone button.`
        : 'Voice commands are off. Turn them on in View > Voice commands; then hold the shortcut (Settings > Voice commands) and talk.',
      point: { target: 'menu-bar', label: 'View > Voice commands' },
    };
  }
  if (/^(?:what can (?:i|you) (?:say|do|ask)|help me|what (?:commands|questions))\b/.test(q)) {
    return { text: 'Try: “where is the board”, “which session needs me”, “what’s running”, “how do I fork a chat”, “open <project>”, “go to notes”, “add to-do buy milk”, “send fix the tests to <project>”.', point: { target: 'help-tab' } };
  }
  if (WHERE.test(q) || /^how do i (?:open|show|find)\b/.test(q)) {
    const place = PLACES.find((p) => p.words.test(q));
    if (place) return { text: `${place.name} ${s.layout === 'chat' ? place.agent : place.ide}`, point: { target: place.target, label: place.name.replace(/^(The|Your) /, '') } };
  }
  if (QUESTION.test(q)) {
    const hit = bestHelpSnippet(q);
    if (hit) {
      const place = PLACES.find((p) => p.words.test(q));
      return { text: `${hit.text.length > 420 ? `${hit.text.slice(0, 419)}…` : hit.text} (Help > ${hit.section.title})`, point: place ? { target: place.target } : { target: 'help-tab', label: hit.section.title }, section: hit.section.id };
    }
  }
  return null;
}
