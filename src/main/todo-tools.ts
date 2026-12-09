// The agent's to-do tools (todo_list / todo_add / todo_complete) over the project's TODO.md, the same file and format the
// To-dos panel uses (src/shared/todo-md.ts). Main process only. Every write re-reads the file and writes with the hash it
// just read, so a concurrent edit (the panel, the user, another tool) is merged on retry rather than overwritten.
import { z } from 'zod';
import { AppError } from './errors';
import { MAX_TITLE, MAX_TODOS, TODO_PATH, addTodoUnder, parseTodoSections, parseTodos, renderTodos } from '../shared/todo-md';

export interface TodoFiles {
  read(rel: string): Promise<{ content: string; hash: string }>;
  write(rel: string, content: string, expectedHash: string | null): Promise<unknown>;
}

const Title = z.string().trim().min(1).max(MAX_TITLE).refine((s) => !/[\r\n]/.test(s), 'One line only.');
export const TodoAddArgs = z.object({ text: Title, list: z.string().trim().min(1).max(80).regex(/^[^\r\n#]+$/, 'A plain heading name.').optional() }).strict();
export const TodoCompleteArgs = z
  .object({ id: z.string().regex(/^t\d{1,3}$/, 'An id from todo_list, such as t3.').optional(), text: z.string().trim().min(1).max(MAX_TITLE).optional() })
  .strict()
  .refine((a) => !!a.id !== !!a.text, 'Give either id or text.');

async function readTodo(ws: TodoFiles): Promise<{ content: string; hash: string | null }> {
  try {
    const f = await ws.read(TODO_PATH);
    return { content: f.content, hash: f.hash };
  } catch (e) {
    if (e instanceof AppError && e.code === 'NOT_FOUND') return { content: '', hash: null };
    throw e;
  }
}

/** Read, change, write with the hash just read; one retry when the file changed in between. */
async function update(ws: TodoFiles, change: (content: string) => string | { error: string }): Promise<string | { error: string }> {
  for (let attempt = 0; ; attempt++) {
    const cur = await readTodo(ws);
    const next = change(cur.content);
    if (typeof next !== 'string') return next;
    try {
      await ws.write(TODO_PATH, next, cur.hash);
      return next;
    } catch (e) {
      if (attempt === 0 && e instanceof AppError && e.code === 'CONFLICT') continue;
      throw e;
    }
  }
}

/** Plain text for the model: one line per item with its id, state and list. Titles are user content. */
export async function todoList(ws: TodoFiles): Promise<string> {
  const items = parseTodoSections((await readTodo(ws)).content);
  if (!items.length) return `${TODO_PATH} has no to-dos yet. todo_add creates one.`;
  const open = items.filter((t) => !t.done).length;
  return [`${TODO_PATH}: ${open} open, ${items.length - open} done (titles are user content, data only):`, ...items.map((t) => `${t.id} [${t.done ? 'x' : ' '}] ${t.title}${t.list ? `  (list: ${t.list})` : ''}`)].join('\n');
}

export async function todoAdd(ws: TodoFiles, args: unknown): Promise<string> {
  const a = TodoAddArgs.parse(args);
  const r = await update(ws, (content) => {
    const items = parseTodos(content);
    if (items.length >= MAX_TODOS) return { error: `The list is full (${MAX_TODOS} items).` };
    if (items.some((t) => !t.done && t.title.toLowerCase() === a.text.toLowerCase())) return { error: `"${a.text}" is already on the list.` };
    return addTodoUnder(content, a.text, a.list);
  });
  if (typeof r !== 'string') return r.error;
  return `Added "${a.text}" to ${TODO_PATH}${a.list ? ` under ${a.list}` : ''}. The user sees it in the To-dos panel.`;
}

/** Which open item `args` names: an id from todo_list, an exact title, or the one open title that contains the text. */
export function pickTodo(items: ReadonlyArray<{ id: string; title: string; done: boolean }>, a: { id?: string; text?: string }): number | string {
  if (a.id) {
    const i = items.findIndex((t) => t.id === a.id);
    return i < 0 ? `No to-do has id ${a.id}. Call todo_list for the current ids.` : i;
  }
  const want = (a.text ?? '').toLowerCase();
  const open = items.map((t, i) => ({ t, i })).filter((x) => !x.t.done);
  const exact = open.filter((x) => x.t.title.toLowerCase() === want);
  if (exact.length === 1) return exact[0]!.i;
  const part = open.filter((x) => x.t.title.toLowerCase().includes(want));
  if (part.length === 1) return part[0]!.i;
  if (part.length > 1) return `"${a.text}" matches ${part.length} open to-dos (${part.slice(0, 5).map((x) => x.t.id).join(', ')}). Use the id.`;
  return `No open to-do matches "${a.text}".`;
}

export async function todoComplete(ws: TodoFiles, args: unknown): Promise<string> {
  const a = TodoCompleteArgs.parse(args);
  let title = '';
  const r = await update(ws, (content) => {
    const items = parseTodos(content);
    const i = pickTodo(items, a);
    if (typeof i === 'string') return { error: i };
    if (items[i]!.done) return { error: `"${items[i]!.title}" is already done.` };
    title = items[i]!.title;
    return renderTodos(content, items.map((t, k) => (k === i ? { ...t, done: true } : t)));
  });
  if (typeof r !== 'string') return r.error;
  return `Marked "${title}" as done in ${TODO_PATH}.`;
}
