// Draw tab: a standalone Excalidraw board. Each drawing is a `.excalidraw` file in the project's `drawings/` folder, saved through
// the ordinary workspace read/write with the same changed-on-disk check as the editor and the notepad, so it is versioned with the
// project and a drawing edited elsewhere is never silently overwritten. The board itself is the same lazily loaded Excalidraw
// component the editor uses, with the full menu (Open, export, command palette, library, theme, canvas background).
import { BOARD_TEMPLATES, templateScene } from './board-templates';
import { Suspense, lazy, useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { useApi, useProjectId } from './project-api';
import { Icon } from './icons';
import { DRAW_DIR, drawPath, drawingNames, nextDrawingName } from './draw';
import { BLANK_SCENE } from './excalidraw-scene';
import { takePendingReveal } from './board-reveal';
import type { WorkspaceStore } from './workspace-store';

const ExcalidrawEditor = lazy(() => import('./ExcalidrawEditor'));

type Status = 'loading' | 'saved' | 'dirty' | 'saving' | 'conflict' | 'error';
const SAVE_DELAY = 600;
const LABEL: Record<Status, string> = { loading: 'Loading…', saved: 'Saved', dirty: 'Unsaved changes', saving: 'Saving…', conflict: 'Changed on disk', error: 'Not saved' };

export function DrawPanel({ useWs }: { useWs: WorkspaceStore }) {
  const api = useApi();
  const projectId = useProjectId();
  /** A drawing an agent changed that is not shown yet (unsaved edits here, or another drawing is open). */
  const [agentNote, setAgentNote] = useState<string | null>(null);
  const root = useWs((s) => s.info?.root ?? null);
  const [names, setNames] = useState<string[] | null>(null);
  const [current, setCurrent] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [rev, setRev] = useState(0); // bumps to remount the board when a different version is loaded from disk
  const revRef = useRef(0);
  /** The board load (rev) whose elements are drawn in one by one, because an agent just drew it. */
  const [revealRev, setRevealRev] = useState<number | null>(null);
  const [status, setStatus] = useState<Status>('loading');
  const [error, setError] = useState('');
  const hash = useRef<string | null>(null);
  const textRef = useRef('');
  const statusRef = useRef<Status>('loading');
  const currentRef = useRef<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const writing = useRef(false);

  const setSt = useCallback((s: Status) => {
    statusRef.current = s;
    setStatus(s);
  }, []);

  const refresh = useCallback(async (): Promise<string[]> => {
    const r = await api.workspace.list({ path: DRAW_DIR });
    const list = r.ok ? drawingNames(r.data.entries) : [];
    setNames(list);
    return list;
  }, [api]);

  // Opens a drawing: reads it and remounts the board on it.
  const open = useCallback(
    async (name: string, opts: { reveal?: boolean } = {}) => {
      clearTimeout(timer.current);
      currentRef.current = name;
      setCurrent(name);
      setAgentNote((n2) => (n2 === name ? null : n2));
      setSt('loading');
      setError('');
      const r = await api.workspace.read({ path: drawPath(name) });
      if (currentRef.current !== name) return; // another drawing was chosen meanwhile
      if (r.ok) {
        hash.current = r.data.hash;
        textRef.current = r.data.content;
        setText(r.data.content);
        revRef.current += 1;
        setRev(revRef.current);
        setRevealRev(opts.reveal ? revRef.current : null);
        setSt('saved');
      } else {
        setError(r.message);
        setSt('error');
      }
    },
    [api, setSt],
  );

  const save = useCallback(
    async (overwrite = false) => {
      clearTimeout(timer.current);
      const name = currentRef.current;
      if (writing.current || !root || !name) return;
      writing.current = true;
      setSt('saving');
      try {
        if (overwrite) {
          const cur = await api.workspace.read({ path: drawPath(name) });
          hash.current = cur.ok ? cur.data.hash : null;
        }
        const sent = textRef.current;
        const r = await api.workspace.write({ path: drawPath(name), content: sent, expectedHash: hash.current });
        if (r.ok) {
          hash.current = r.data.hash;
          setError('');
          setSt(textRef.current === sent ? 'saved' : 'dirty');
          if (textRef.current !== sent) timer.current = setTimeout(() => void save(), SAVE_DELAY);
        } else if (r.code === 'CONFLICT') {
          setSt('conflict');
        } else {
          setError(r.message);
          setSt('error');
        }
      } finally {
        writing.current = false;
      }
    },
    [api, root, setSt],
  );

  const edit = useCallback(
    (t: string) => {
      textRef.current = t;
      if (statusRef.current === 'conflict') return; // the user chooses how to resolve before anything is written
      setSt('dirty');
      clearTimeout(timer.current);
      timer.current = setTimeout(() => void save(), SAVE_DELAY);
    },
    [save, setSt],
  );

  const create = useCallback(async (content: string = BLANK_SCENE) => {
    // The open board's last strokes may still be waiting for autosave. Stay on it if they can't be saved.
    if (statusRef.current === 'dirty') {
      await save();
      const after = statusRef.current as Status;
      if (after === 'conflict' || after === 'error') return;
    }
    const taken = names ?? (await refresh());
    const name = nextDrawingName(taken);
    const dir = await api.workspace.mkdir({ path: DRAW_DIR });
    if (!dir.ok && dir.code !== 'CONFLICT') {
      setError(dir.message);
      setSt('error');
      return;
    }
    const w = await api.workspace.write({ path: drawPath(name), content, expectedHash: null });
    if (!w.ok) {
      setError(w.message);
      setSt('error');
      return;
    }
    await refresh();
    await open(name);
  }, [api, names, open, refresh, save, setSt]);

  // First load, and again when another folder is opened in this view: list the drawings and open the first.
  useEffect(() => {
    clearTimeout(timer.current);
    currentRef.current = null;
    hash.current = null;
    textRef.current = '';
    setCurrent(null);
    setText('');
    setNames(null);
    setSt('loading');
    if (!root) return;
    void refresh().then((list) => {
      // Opened because an agent drew a board: show that one, drawn in.
      const want = takePendingReveal(projectId);
      const name = want?.startsWith(`${DRAW_DIR}/`) ? want.slice(DRAW_DIR.length + 1) : null;
      if (name && list.includes(name)) void open(name, { reveal: true });
      else if (list[0]) void open(list[0]);
      else setSt('saved');
    });
  }, [root, refresh, open, setSt, projectId]);

  // An agent or another tool changed the folder: refresh the list, and pick up the open drawing unless there are unsaved edits.
  useEffect(
    () =>
      api.events?.on('workspace:changed', () => {
        if (!root || writing.current) return;
        void refresh().then(async (list) => {
          const name = currentRef.current;
          if (!name || statusRef.current !== 'saved') return;
          if (!list.includes(name)) return;
          const r = await api.workspace.read({ path: drawPath(name) });
          if (r.ok && r.data.hash !== hash.current && statusRef.current === 'saved' && currentRef.current === name) {
            hash.current = r.data.hash;
            textRef.current = r.data.content;
            setText(r.data.content);
          }
        });
      }),
    [api, root, refresh],
  );

  // An agent tool (draw_flow / add_note) wrote a board: show it live, its new elements drawn in one by one. The open
  // drawing is updated in place (viewport kept) only when it has no unsaved edits; another drawing is switched to when
  // the open one has nothing unsaved. Otherwise a note offers to load it instead.
  useEffect(
    () =>
      api.events?.on('agent:changed', (e) => {
        if (e.kind !== 'board' || e.projectId !== projectId || !root) return;
        const prefix = `${DRAW_DIR}/`;
        if (!e.path.startsWith(prefix) || e.path.slice(prefix.length).includes('/')) return;
        takePendingReveal(projectId, e.path); // handled here, so a later first load does not replay it
        const name = e.path.slice(prefix.length);
        void refresh().then(async (list) => {
          if (!list.includes(name)) return;
          const cur = currentRef.current;
          if (!cur) return void open(name, { reveal: true });
          if (statusRef.current !== 'saved' || writing.current) return setAgentNote(name);
          if (cur !== name) return void open(name, { reveal: true });
          const r = await api.workspace.read({ path: drawPath(name) });
          if (r.ok && r.data.hash !== hash.current && statusRef.current === 'saved' && currentRef.current === name) {
            hash.current = r.data.hash;
            textRef.current = r.data.content;
            setText(r.data.content);
          }
        });
      }),
    [api, root, refresh, open, projectId],
  );

  // Leaving the view (or closing the project) saves what is pending.
  useEffect(
    () => () => {
      if (statusRef.current === 'dirty') void save();
    },
    [save],
  );

  if (!root) {
    return (
      <div className="draw-empty muted">
        <Icon name="pencil" />
        <span>Open a folder to keep boards in the project.</span>
      </div>
    );
  }

  const templates = (picked?: (e: MouseEvent<HTMLButtonElement>) => void) => (
    <div className="draw-templates" role="group" aria-label="Start from a template">
      {BOARD_TEMPLATES.map((t) => (
        <button
          key={t.id}
          type="button"
          className="draw-template"
          data-kind={t.id}
          onClick={(e) => {
            picked?.(e);
            void create(templateScene(t.build()));
          }}
        >
          <span className="draw-template-art" aria-hidden="true"><i /><i /><i /><i /></span>
          {t.label}
        </button>
      ))}
    </div>
  );

  return (
    <div className="draw">
      <div className="draw-bar">
        {names && names.length > 0 ? (
          <select
            className="draw-select"
            aria-label="Board"
            value={current ?? ''}
            onChange={(e) => {
              if (statusRef.current === 'dirty') void save();
              void open(e.target.value);
            }}
          >
            {names.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        ) : (
          <span className="muted small">No boards yet</span>
        )}
        <button type="button" className="btn small" onClick={() => void create()}>
          <Icon name="plus" /> New board
        </button>
        {names && names.length > 0 && (
          <>
            <button type="button" className="btn small draw-template-btn" popoverTarget="draw-template-pop">
              Templates
            </button>
            <div id="draw-template-pop" className="draw-template-pop" popover="auto">
              {templates((e) => e.currentTarget.closest<HTMLElement>('[popover]')?.hidePopover())}
            </div>
          </>
        )}
        <span className="draw-folder muted small">{DRAW_DIR}/</span>
        {current && (
          <span className={`draw-status small ${status === 'saved' ? 'muted' : ''}`} role="status" data-status={status}>
            {LABEL[status]}
          </span>
        )}
      </div>
      {agentNote && (
        <div className="composer-note draw-agent-note" role="status">
          <span>{agentNote === current ? 'Agent updated this board.' : `Agent updated ${agentNote}.`}{agentNote === current && status !== 'saved' ? ' Loading it replaces your unsaved changes.' : ''}</span>
          <button
            type="button"
            className="btn small"
            onClick={() => {
              const name = agentNote;
              setAgentNote(null);
              void open(name);
            }}
          >
            Load
          </button>
          <button type="button" className="btn small" onClick={() => setAgentNote(null)}>
            Dismiss
          </button>
        </div>
      )}
      {status === 'conflict' && (
        <div className="composer-note draw-conflict" role="alert">
          <span>{current} changed on disk since it was opened. Your board is kept here and has not been saved.</span>
          <button type="button" className="btn small" onClick={() => void save(true)}>
            Keep mine
          </button>
          <button type="button" className="btn small" onClick={() => current && void open(current)}>
            Load disk version
          </button>
        </div>
      )}
      {status === 'error' && error && (
        <p className="composer-note" role="alert">
          {error}{' '}
          {current && (
            <button type="button" className="btn small" onClick={() => void save()}>
              Retry
            </button>
          )}
        </p>
      )}
      {current && status !== 'loading' ? (
        <Suspense fallback={<p className="editor-loading muted small">Loading the board…</p>}>
          <ExcalidrawEditor key={`${current}:${rev}`} text={text} onChange={edit} onSave={() => void save()} standalone reveal={revealRev === rev} />
        </Suspense>
      ) : (
        <div className="draw-empty muted">
          {names && names.length === 0 ? (
            <>
              <Icon name="pencil" />
              <span>Sketch diagrams, flows and kanban boards. Each board is saved in this project.</span>
              {templates()}
            </>
          ) : (
            <span>Loading…</span>
          )}
        </div>
      )}
    </div>
  );
}
