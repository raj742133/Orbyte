// To-do list for the project, kept in TODO.md as a plain "- [ ] item" checklist (versioned, and the agent can read it).
// Every change re-reads the file first and writes back with the hash it just read, so an edit made elsewhere (by the agent,
// or by hand) is merged rather than overwritten. Voice commands ("add buy milk", "finish the second one") go through the
// existing on-device dictation; only the final text of a phrase is acted on, never the live partial.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useApi } from './project-api';
import { useDictation } from './dictation';
import { DictationNotes, VoiceWave } from './DictationNotes';
import { Icon } from './icons';
import { NotionSync } from './NotionSync';
import { MAX_TITLE, TODO_PATH, type Todo, addTodo, parseTodos, parseVoiceCommand, removeTodo, renderTodos, setDone } from './todos';
import type { WorkspaceStore } from './workspace-store';

type Load = 'loading' | 'ready' | 'error';

export function TodoPanel({ useWs }: { useWs: WorkspaceStore }) {
  const api = useApi();
  const root = useWs((s) => s.info?.root ?? null);
  const [todos, setTodos] = useState<Todo[]>([]);
  const [load, setLoad] = useState<Load>('loading');
  const [error, setError] = useState('');
  const [note, setNote] = useState(''); // outcome of the last voice command
  const [draft, setDraft] = useState('');
  const [showDone, setShowDone] = useState(true);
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
    setNote('');
    if (root) void reload();
  }, [root, reload]);

  // The agent or another tool edited the folder: pick the list up again (unless one of our own writes is in flight).
  useEffect(() => api.events?.on('workspace:changed', () => busy.current === 0 && void reload()), [api, reload]);

  const add = (title: string) => mutate((cur) => addTodo(cur, title));
  const submit = () => {
    const t = draft.trim();
    if (!t) return;
    setDraft('');
    setNote('');
    void add(t);
  };

  // Voice: a phrase that is a to-do command runs it; anything else lands in the input so nothing is lost or guessed.
  const heard = (sentence: string) =>
    mutate((cur) => {
      const a = parseVoiceCommand(sentence, cur);
      if (!a) {
        setDraft((d) => (d ? `${d} ${sentence}` : sentence));
        setNote('');
        return null;
      }
      switch (a.kind) {
        case 'add': {
          setNote(`Added “${a.title}”.`);
          return addTodo(cur, a.title);
        }
        case 'done':
        case 'undone': {
          const t = cur[a.index]!;
          setNote(a.kind === 'done' ? `Finished “${t.title}”.` : `Reopened “${t.title}”.`);
          return setDone(cur, a.index, a.kind === 'done');
        }
        case 'delete': {
          setNote(`Deleted “${cur[a.index]!.title}”.`);
          return removeTodo(cur, a.index);
        }
        case 'clear-done': {
          const left = cur.filter((t) => !t.done);
          setNote(left.length === cur.length ? 'Nothing completed to clear.' : `Cleared ${cur.length - left.length} completed.`);
          return left.length === cur.length ? null : left.map((t, i) => ({ ...t, id: `t${i}` }));
        }
        case 'miss': {
          setNote(`I couldn't find “${a.target}” on the list.`);
          return null;
        }
      }
    });
  const dictation = useDictation(api.voice, api.events, (kind, spoken) => {
    if (kind !== 'final') return;
    const s = spoken.trim();
    if (s) void heard(s);
  });

  if (!root) {
    return (
      <div className="notepad-empty muted">
        <Icon name="check" />
        <span>Open a folder to keep a to-do list in the project.</span>
      </div>
    );
  }

  const open = todos.map((t, i) => ({ t, i })).filter((x) => !x.t.done);
  const done = todos.map((t, i) => ({ t, i })).filter((x) => x.t.done);
  const row = ({ t, i }: { t: Todo; i: number }) => (
    <li key={`${t.id}:${t.title}`} className="todo-row" data-done={t.done || undefined}>
      <input
        type="checkbox"
        className="todo-check"
        checked={t.done}
        aria-label={`${t.done ? 'Reopen' : 'Finish'} ${t.title}`}
        onChange={() => void mutate((cur) => (cur[i]?.title === t.title ? setDone(cur, i, !t.done) : null))}
      />
      <span className="todo-title">{t.title}</span>
      <button type="button" className="icon-btn todo-del" aria-label={`Delete ${t.title}`} title="Delete" onClick={() => void mutate((cur) => (cur[i]?.title === t.title ? removeTodo(cur, i) : null))}>
        <Icon name="trash" />
      </button>
    </li>
  );

  return (
    <div className="notepad todo">
      <div className="notepad-bar">
        <span className="notepad-file muted small">{TODO_PATH}</span>
        <span className="small muted" role="status">
          {load === 'loading' ? 'Loading…' : `${open.length} open${done.length ? ` · ${done.length} done` : ''}`}
        </span>
        {api.voice && (
          <button
            type="button"
            className={`icon-btn${dictation.listening ? ' recording' : ''}`}
            aria-label={dictation.listening ? 'Stop voice commands' : 'Voice commands'}
            aria-pressed={dictation.listening}
            title={dictation.listening ? 'Stop (microphone is on)' : 'Say “add buy milk”, “finish the second one”, “delete the last one”'}
            disabled={dictation.busy || load === 'loading'}
            onClick={dictation.toggle}
          >
            <Icon name="mic" />
          </button>
        )}
      </div>
      {dictation.listening && (
        <div className="voice-strip" role="status" aria-label="Listening">
          <VoiceWave level={dictation.level} />
          <span className="muted small">Listening… say “add …”, “finish …”, “delete …”</span>
        </div>
      )}
      {todos.length > 0 && (
        <div className="todo-progress" role="progressbar" aria-label="Completed" aria-valuemin={0} aria-valuemax={todos.length} aria-valuenow={done.length}>
          <span style={{ width: `${Math.round((done.length / todos.length) * 100)}%` }} />
        </div>
      )}
      <DictationNotes dictation={dictation} />
      {note && (
        <p className="small todo-note" role="status">
          {note}
        </p>
      )}
      {error && (
        <p className="composer-note" role="alert">
          {error}{' '}
          <button type="button" className="btn small" onClick={() => void reload()}>
            Reload
          </button>
        </p>
      )}
      <form
        className="todo-add"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <input className="todo-input" aria-label="Add a to-do" placeholder="Add a to-do" value={draft} maxLength={MAX_TITLE} onChange={(e) => setDraft(e.target.value)} />
        <button type="submit" className="btn small" disabled={!draft.trim()}>
          Add
        </button>
      </form>
      {load === 'ready' && !todos.length && <p className="muted small todo-empty">Nothing to do yet. Add one above, or use the microphone.</p>}
      <ul className="todo-list" aria-label="Open to-dos">
        {open.map(row)}
      </ul>
      {done.length > 0 && (
        <section className="todo-done">
          <button type="button" className="todo-done-head" aria-expanded={showDone} onClick={() => setShowDone((v) => !v)}>
            <span className="todo-caret" aria-hidden="true">
              {showDone ? '▾' : '▸'}
            </span>
            Completed · {done.length}
          </button>
          {showDone && (
            <ul className="todo-list" aria-label="Completed to-dos">
              {done.map(row)}
            </ul>
          )}
          <button type="button" className="btn small" onClick={() => void mutate((cur) => cur.filter((t) => !t.done).map((t, i) => ({ ...t, id: `t${i}` })))}>
            Clear completed
          </button>
        </section>
      )}
      <NotionSync
        todos={todos}
        onMerged={(merged) => mutate(() => merged.map((t, i) => ({ id: `t${i}`, title: t.title, done: t.done })))}
      />
    </div>
  );
}
