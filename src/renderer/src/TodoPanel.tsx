// To-do list for the project, kept in TODO.md as a plain "- [ ] item" checklist (versioned, and the agent can read it).
// Reading and writing go through useTodoFile (re-read, then write with the hash just read). Voice commands ("add buy milk",
// "finish the second one") go through the existing on-device dictation; only the final text of a phrase is acted on.
import { useState } from 'react';
import { useApi } from './project-api';
import { useDictation } from './dictation';
import { DictationNotes, VoiceWave } from './DictationNotes';
import { Icon } from './icons';
import { NotionSync } from './NotionSync';
import { useTodoFile } from './todo-file';
import { MAX_TITLE, TODO_PATH, type Todo, addTodo, parseVoiceCommand, removeTodo, setDone } from './todos';
import type { WorkspaceStore } from './workspace-store';

export function TodoPanel({ useWs }: { useWs: WorkspaceStore }) {
  const api = useApi();
  const { root, todos, load, error, reload, mutate } = useTodoFile(useWs);
  const [note, setNote] = useState(''); // outcome of the last voice command
  const [draft, setDraft] = useState('');
  const [showDone, setShowDone] = useState(true);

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
      <div className="notes-empty">
        <span className="notes-empty-icon" aria-hidden="true">
          <Icon name="listChecks" />
        </span>
        <p className="notes-empty-title">No folder open</p>
        <p className="small muted">Open a folder to keep a to-do list in the project.</p>
      </div>
    );
  }

  const open = todos.map((t, i) => ({ t, i })).filter((x) => !x.t.done);
  const done = todos.map((t, i) => ({ t, i })).filter((x) => x.t.done);
  const row = ({ t, i }: { t: Todo; i: number }) => (
    <li key={`${t.id}:${t.title}`} className="todo-row" data-done={t.done || undefined}>
      <span className="tick">
        <input
          type="checkbox"
          checked={t.done}
          aria-label={`${t.done ? 'Reopen' : 'Finish'} ${t.title}`}
          onChange={() => void mutate((cur) => (cur[i]?.title === t.title ? setDone(cur, i, !t.done) : null))}
        />
        <Icon name="check" />
      </span>
      <span className="todo-title">{t.title}</span>
      <span className="todo-actions">
        <button type="button" className="icon-btn ghost todo-del" aria-label={`Delete ${t.title}`} title="Delete" onClick={() => void mutate((cur) => (cur[i]?.title === t.title ? removeTodo(cur, i) : null))}>
          <Icon name="trash" />
        </button>
      </span>
    </li>
  );

  return (
    <div className="notes-page todo">
      <div className="notes-toolbar">
        <span className="notes-file">
          <Icon name="fileText" />
          {TODO_PATH}
        </span>
        <span className="notes-status small muted" role="status">
          {load === 'loading' ? 'Loading…' : `${open.length} open${done.length ? ` · ${done.length} done` : ''}`}
        </span>
        <span className="notes-toolbar-end">
          <NotionSync variant="inline" todos={todos} onMerged={(merged) => mutate(() => merged.map((t, i) => ({ id: `t${i}`, title: t.title, done: t.done })))} />
          {api.voice && (
            <button
              type="button"
              className={`icon-btn ghost${dictation.listening ? ' recording' : ''}`}
              aria-label={dictation.listening ? 'Stop voice commands' : 'Voice commands'}
              aria-pressed={dictation.listening}
              title={dictation.listening ? 'Stop (microphone is on)' : 'Say “add buy milk”, “finish the second one”, “delete the last one”'}
              disabled={dictation.busy || load === 'loading'}
              onClick={dictation.toggle}
            >
              <Icon name="mic" />
            </button>
          )}
        </span>
      </div>
      <div className="notes-scroll">
        <div className="notes-column">
          {dictation.listening && (
            <div className="voice-strip" role="status" aria-label="Listening">
              <VoiceWave level={dictation.level} />
              <span className="muted small">Listening… say “add …”, “finish …”, “delete …”</span>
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
            <Icon name="plus" />
            <input className="todo-input" aria-label="Add a to-do" placeholder="Add a to-do and press Enter" value={draft} maxLength={MAX_TITLE} onChange={(e) => setDraft(e.target.value)} />
            <button type="submit" className="btn small primary" disabled={!draft.trim()}>
              Add
            </button>
          </form>
          {todos.length > 0 && (
            <div className="todo-progress" role="progressbar" aria-label="Completed" aria-valuemin={0} aria-valuemax={todos.length} aria-valuenow={done.length}>
              <span style={{ width: `${Math.round((done.length / todos.length) * 100)}%` }} />
            </div>
          )}
          {load === 'ready' && !todos.length && (
            <div className="notes-empty notes-empty-inline">
              <span className="notes-empty-icon" aria-hidden="true">
                <Icon name="listChecks" />
              </span>
              <p className="notes-empty-title">Nothing to do yet</p>
              <p className="small muted">Type a task above and press Enter{api.voice ? ', or say “add …” with the microphone' : ''}. It is saved to {TODO_PATH}.</p>
            </div>
          )}
          {open.length > 0 && (
            <ul className="todo-list" aria-label="Open to-dos">
              {open.map(row)}
            </ul>
          )}
          {open.length === 0 && done.length > 0 && <p className="small muted todo-all-done">All done. Nice work.</p>}
          {done.length > 0 && (
            <section className="todo-done" aria-label="Completed">
              <div className="todo-done-bar">
                <button type="button" className="todo-done-head" aria-expanded={showDone} onClick={() => setShowDone((v) => !v)}>
                  <Icon name={showDone ? 'chevronDown' : 'chevronRight'} />
                  Completed <span className="notes-count">{done.length}</span>
                </button>
                <button type="button" className="btn small ghost" onClick={() => void mutate((cur) => cur.filter((t) => !t.done).map((t, i) => ({ ...t, id: `t${i}` })))}>
                  Clear completed
                </button>
              </div>
              {showDone && (
                <ul className="todo-list" aria-label="Completed to-dos">
                  {done.map(row)}
                </ul>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
