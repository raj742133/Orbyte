// Per-project to-do list kept in the project as TODO.md (a plain "- [ ] item" checklist, so it is versioned and the agent can
// read it like any file). Pure helpers only: parse/serialize the checklist and turn a spoken sentence into a list action.

export const TODO_PATH = 'TODO.md';
export const MAX_TODOS = 500;
export const MAX_TITLE = 300;

export interface Todo {
  id: string;
  title: string;
  done: boolean;
}

const LINE = /^\s*[-*]\s+\[([ xX])\]\s+(.*\S)\s*$/;

/** Reads the checklist lines of a TODO.md; any other line (a heading, prose) is ignored and not preserved. */
export function parseTodos(text: string): Todo[] {
  const out: Todo[] = [];
  for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
    const m = LINE.exec(raw);
    if (m && out.length < MAX_TODOS) out.push({ id: `t${out.length}`, title: m[2]!.slice(0, MAX_TITLE), done: m[1] !== ' ' });
  }
  return out;
}

const fmt = (t: Todo): string => `- [${t.done ? 'x' : ' '}] ${t.title.replace(/\s+/g, ' ').trim()}`;

/** A fresh TODO.md for a list. */
export function serializeTodos(todos: Todo[]): string {
  const body = todos.map(fmt).join('\n');
  return `# To-do\n\n${body}${body ? '\n' : ''}`;
}

/**
 * Writes `todos` back into an existing TODO.md without disturbing anything that is not a checklist line (headings, prose):
 * each checklist line is rewritten in place, removed items drop their line, and new items go after the last checklist line.
 */
export function renderTodos(original: string, todos: Todo[]): string {
  if (!original.trim()) return serializeTodos(todos);
  const lines = original.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const out: string[] = [];
  let k = 0;
  let lastSlot = -1;
  for (const line of lines) {
    if (!LINE.test(line)) {
      out.push(line);
      continue;
    }
    if (k < todos.length) {
      out.push(fmt(todos[k]!));
      lastSlot = out.length - 1;
    }
    k++;
  }
  const extra = todos.slice(k).map(fmt);
  if (extra.length) {
    if (lastSlot < 0) out.push('', ...extra);
    else out.splice(lastSlot + 1, 0, ...extra);
  }
  return `${out.join('\n')}\n`;
}

const clean = (t: string): string => t.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE);

export function addTodo(todos: Todo[], title: string): Todo[] {
  const t = clean(title);
  if (!t || todos.length >= MAX_TODOS) return todos;
  return reindex([...todos, { id: '', title: t, done: false }]);
}
export const setDone = (todos: Todo[], index: number, done: boolean): Todo[] => todos.map((t, i) => (i === index ? { ...t, done } : t));
export const removeTodo = (todos: Todo[], index: number): Todo[] => reindex(todos.filter((_, i) => i !== index));
const reindex = (todos: Todo[]): Todo[] => todos.map((t, i) => ({ ...t, id: `t${i}` }));

export type VoiceAction =
  | { kind: 'add'; title: string }
  | { kind: 'done' | 'undone' | 'delete'; index: number }
  | { kind: 'clear-done' }
  | { kind: 'miss'; verb: 'done' | 'undone' | 'delete'; target: string };

const ORDINALS: Record<string, number> = { first: 1, '1st': 1, second: 2, '2nd': 2, third: 3, '3rd': 3, fourth: 4, '4th': 4, fifth: 5, '5th': 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10, last: -1 };
const NUMBERS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const STOP = new Set(['the', 'a', 'an', 'to', 'do', 'task', 'item', 'todo', 'to-do', 'my', 'that', 'this', 'one', 'it', 'as', 'please', 'in', 'on', 'of', 'for', 'list']);

const words = (s: string): string[] => s.toLowerCase().replace(/[^\p{L}\p{N}\s'-]/gu, ' ').split(/\s+/).filter(Boolean);

/** Which item a spoken target means: "the first one", "number 3", "last", or the item whose words best match. -1 when none. */
export function resolveTarget(todos: Todo[], target: string, pool: (t: Todo) => boolean = () => true): number {
  const w = words(target);
  const idxs = todos.map((_, i) => i).filter((i) => pool(todos[i]!));
  if (!idxs.length || !w.length) return -1;
  for (let k = 0; k < w.length; k++) {
    const word = w[k]!;
    let n: number | undefined = ORDINALS[word];
    if (n === undefined && (word === 'number' || word === 'no' || word === '#') && w[k + 1]) n = /^\d+$/.test(w[k + 1]!) ? Number(w[k + 1]) : NUMBERS[w[k + 1]!];
    if (n === undefined && /^\d+$/.test(word) && w.length <= 2) n = Number(word);
    if (n !== undefined) {
      const pick = n === -1 ? idxs[idxs.length - 1] : idxs[n - 1];
      return pick ?? -1;
    }
  }
  const key = w.filter((x) => !STOP.has(x));
  if (!key.length) return -1;
  let best = -1;
  let bestScore = 0;
  for (const i of idxs) {
    const hay = new Set(words(todos[i]!.title));
    const hits = key.filter((x) => hay.has(x) || [...hay].some((h) => h.length > 3 && x.length > 3 && (h.startsWith(x) || x.startsWith(h)))).length;
    const score = hits / key.length;
    if (hits > 0 && score > bestScore) {
      best = i;
      bestScore = score;
    }
  }
  return bestScore >= 0.5 ? best : -1;
}

const ADD = /^(?:please\s+)?(?:add|create|new|put|remember(?:\s+to)?)\s+(?:a\s+|an\s+|the\s+)?(?:(?:new\s+)?(?:to-?do|task|item|reminder)\s+)?(?:to\s+(?:do\s+)?|that\s+|called\s+|named\s+|for\s+)?(.+)$/i;
const DONE = /^(?:please\s+)?(?:(?:mark|set|tick|check)\s+(?:off\s+)?(.+?)\s+(?:as\s+)?(?:done|complete[d]?|finished)|(?:finish|complete|check\s+off|tick\s+off|cross\s+off)\s+(.+)|(.+?)\s+(?:is\s+)?(?:done|complete[d]?|finished))$/i;
const UNDONE = /^(?:please\s+)?(?:(?:mark|set)\s+(.+?)\s+(?:as\s+)?(?:not\s+done|undone|incomplete|open)|(?:reopen|re-open|uncheck|untick|undo)\s+(.+))$/i;
const DELETE = /^(?:please\s+)?(?:delete|remove|drop|discard|erase)\s+(.+)$/i;
const CLEAR = /^(?:please\s+)?(?:clear|remove|delete|hide)\s+(?:all\s+)?(?:the\s+)?(?:done|completed|finished)(?:\s+(?:tasks|items|to-?dos))?$/i;

/**
 * Turns one spoken sentence into a list action, or null when it is not a to-do command (so the caller can treat it as
 * plain speech). "add buy milk" adds; "finish the second one" / "mark milk as done" completes; "delete the last one" removes.
 * A command that names nothing on the list comes back as `miss` so the UI can say so instead of guessing.
 */
export function parseVoiceCommand(sentence: string, todos: Todo[]): VoiceAction | null {
  const s = sentence.trim().replace(/[.!?]+$/, '');
  if (!s) return null;
  if (CLEAR.test(s)) return { kind: 'clear-done' };
  let m = ADD.exec(s);
  if (m?.[1]) {
    const title = clean(m[1]);
    return title ? { kind: 'add', title: title.charAt(0).toUpperCase() + title.slice(1) } : null;
  }
  m = UNDONE.exec(s);
  if (m) return locate('undone', m[1] ?? m[2] ?? '', todos);
  m = DELETE.exec(s);
  if (m?.[1]) return locate('delete', m[1], todos);
  m = DONE.exec(s);
  if (m) return locate('done', m[1] ?? m[2] ?? m[3] ?? '', todos);
  return null;
}

function locate(verb: 'done' | 'undone' | 'delete', target: string, todos: Todo[]): VoiceAction {
  // Completing prefers open items and reopening prefers done ones, so "the first one" means the first one that could change.
  const pool = verb === 'done' ? (t: Todo) => !t.done : verb === 'undone' ? (t: Todo) => t.done : () => true;
  let index = resolveTarget(todos, target, pool);
  if (index < 0 && verb !== 'delete') index = resolveTarget(todos, target);
  return index < 0 ? { kind: 'miss', verb, target: target.trim() } : { kind: verb, index };
}
