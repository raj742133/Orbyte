// TODO.md for the open project: read it, and change it one step at a time. Every change re-reads the file first and
// writes back with the hash it just read, so an edit made elsewhere (by the agent, or by hand) is merged rather than
// overwritten. Shared by the To-dos tab and the Notion tab.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useApi, useProjectId } from './project-api';
import { TODO_PATH, type Todo, parseTodos, renderTodos } from './todos';
import type { WorkspaceStore } from './workspace-store';

export type TodoLoad = 'loading' | 'ready' | 'error';

export function useTodoFile(useWs: WorkspaceStore) {
  const api = useApi();
  const projectId = useProjectId();
  const root = useWs((s) => s.info?.root ?? null);
  const [todos, setTodos] = useState<Todo[]>([]);
  const [load, setLoad] = useState<TodoLoad>('loading');
  const [error, setError] = useState('');
  const chain = useRef<Promise<void>>(Promise.resolve());
  const busy = useRef(0);

  const reload = useCallback(async () => {
    const r = await api.workspace.read({ path: TODO_PATH });
    if (r.ok) {
      setTodos(parseTodos(r.data.content));
      setLoad('ready');
      setError('');
    } else if (r.code === 'NOT_FOUND') {
      setTodos([]);
      setLoad('ready');
    } else {
      setError(r.message);
      setLoad('error');
    }
  }, [api]);

  // Read-modify-write, one at a time. `fn` gets the list as it is on disk right now and returns the new list (or null for no change).
  const mutate = useCallback(
    (fn: (cur: Todo[]) => Todo[] | null): Promise<void> => {
      busy.current++;
      chain.current = chain.current
        .then(async () => {
          const r = await api.workspace.read({ path: TODO_PATH });
          let original = '';
          let expected: string | null = null;
          if (r.ok) {
            original = r.data.content;
            expected = r.data.hash;
          } else if (r.code !== 'NOT_FOUND') {
            setError(r.message);
            return;
          }
          const next = fn(parseTodos(original));
          if (!next) return;
          const w = await api.workspace.write({ path: TODO_PATH, content: renderTodos(original, next), expectedHash: expected });
          if (w.ok) {
            setTodos(next);
            setError('');
          } else {
            await reload();
            setError(w.code === 'CONFLICT' ? 'TODO.md changed while saving. Try again.' : w.message);
          }
        })
        .catch((e: unknown) => setError(e instanceof Error ? e.message : 'Could not update the to-do list.'))
        .finally(() => {
          busy.current--;
        });
      return chain.current;
    },
    [api, reload],
  );

  useEffect(() => {
    setTodos([]);
    setLoad('loading');
    if (root) void reload();
  }, [root, reload]);

  // The agent or another tool edited the folder: pick the list up again (unless one of our own writes is in flight).
  useEffect(() => api.events?.on('workspace:changed', () => busy.current === 0 && void reload()), [api, reload]);
  // An agent tool (todo_add / todo_complete) wrote TODO.md in this project: show it now, without waiting for the file watcher.
  useEffect(() => api.events?.on('agent:changed', (e) => e.kind === 'todos' && e.projectId === projectId && busy.current === 0 && void reload()), [api, reload, projectId]);

  return { root, todos, load, error, reload, mutate };
}
