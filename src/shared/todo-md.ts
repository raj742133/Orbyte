// TODO.md checklist format, shared by the To-dos panel (renderer) and the agent's to-do tools (main). Pure: no I/O.
// The file is a plain "- [ ] item" checklist; headings and prose are left as they are.

export const TODO_PATH = 'TODO.md';
export const MAX_TODOS = 500;
export const MAX_TITLE = 300;

export interface Todo {
  id: string;
  title: string;
  done: boolean;
}

const LINE = /^\s*[-*]\s+\[([ xX])\]\s+(.*\S)\s*$/;
const HEADING = /^#{1,6}\s+(.*\S)\s*$/;

/** Reads the checklist lines of a TODO.md; any other line (a heading, prose) is ignored and not preserved. */
export function parseTodos(text: string): Todo[] {
  const out: Todo[] = [];
  for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
    const m = LINE.exec(raw);
    if (m && out.length < MAX_TODOS) out.push({ id: `t${out.length}`, title: m[2]!.slice(0, MAX_TITLE), done: m[1] !== ' ' });
  }
  return out;
}

/** Like parseTodos, plus the nearest heading above each item (its "list"), or null. */
export function parseTodoSections(text: string): Array<Todo & { list: string | null }> {
  const out: Array<Todo & { list: string | null }> = [];
  let list: string | null = null;
  for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
    const h = HEADING.exec(raw);
    if (h) {
      list = /^to-?do$/i.test(h[1]!.trim()) ? null : h[1]!.trim().slice(0, 80);
      continue;
    }
    const m = LINE.exec(raw);
    if (m && out.length < MAX_TODOS) out.push({ id: `t${out.length}`, title: m[2]!.slice(0, MAX_TITLE), done: m[1] !== ' ', list });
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

/**
 * Adds one open item under the heading named `list` (case-insensitive), after that section's last checklist line;
 * a missing heading is created at the end. Without `list` this is renderTodos with the item appended.
 */
export function addTodoUnder(original: string, title: string, list?: string): string {
  const t = title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE);
  if (!list) return renderTodos(original, [...parseTodos(original), { id: '', title: t, done: false }]);
  const item = fmt({ id: '', title: t, done: false });
  const name = list.replace(/\s+/g, ' ').trim().slice(0, 80);
  const lines = original.trim() ? original.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n') : ['# To-do'];
  const at = lines.findIndex((l) => HEADING.exec(l)?.[1]?.trim().toLowerCase() === name.toLowerCase());
  if (at < 0) return `${[...lines, '', `## ${name}`, '', item].join('\n')}\n`;
  let insert = at + 1;
  for (let i = at + 1; i < lines.length && !HEADING.test(lines[i]!); i++) if (LINE.test(lines[i]!)) insert = i + 1;
  lines.splice(insert, 0, item);
  return `${lines.join('\n')}\n`;
}
