// Notepad view: free-form notes saved in the project as NOTES.md (so they are versioned and visible to the agent like any
// file). Saving goes through the ordinary workspace read/write, with the same changed-on-disk check as the editor, so a
// note edited elsewhere is never silently overwritten. Voice goes through the existing on-device dictation.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useApi } from './project-api';
import { useDictation } from './dictation';
import { DictationNotes, VoiceWave } from './DictationNotes';
import { Icon } from './icons';
import { MAX_NOTE, NOTES_PATH, splice } from './notepad';
import type { WorkspaceStore } from './workspace-store';

type Status = 'loading' | 'saved' | 'dirty' | 'saving' | 'conflict' | 'error';
const SAVE_DELAY = 800;

const LABEL: Record<Status, string> = {
  loading: 'Loading…',
  saved: 'Saved',
  dirty: 'Unsaved changes',
  saving: 'Saving…',
  conflict: 'Changed on disk',
  error: 'Not saved',
};

export function NotepadPanel({ useWs }: { useWs: WorkspaceStore }) {
  const api = useApi();
  const root = useWs((s) => s.info?.root ?? null);
  const [text, setText] = useState('');
  const [status, setStatus] = useState<Status>('loading');
  const [error, setError] = useState('');
  const area = useRef<HTMLTextAreaElement>(null);
  // What the file looked like when we last read or wrote it: null means it does not exist yet.
  const hash = useRef<string | null>(null);
  const textRef = useRef('');
  const statusRef = useRef<Status>('loading');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const writing = useRef(false);

  const setSt = useCallback((s: Status) => {
    statusRef.current = s;
    setStatus(s);
  }, []);
  const put = useCallback((t: string) => {
    textRef.current = t;
    setText(t);
  }, []);

  // Reads the note from disk. `force` replaces what is on screen (used for the first load and "Load disk version").
  const load = useCallback(async () => {
    const r = await api.workspace.read({ path: NOTES_PATH });
    if (r.ok) {
      hash.current = r.data.hash;
      if (statusRef.current === 'loading' || statusRef.current === 'saved' || statusRef.current === 'conflict') {
        put(r.data.content);
        setSt('saved');
        setError('');
      }
    } else if (r.code === 'NOT_FOUND') {
      hash.current = null;
      if (statusRef.current === 'loading') {
        put('');
        setSt('saved');
      }
    } else {
      setError(r.message);
      setSt('error');
    }
  }, [api, put, setSt]);

  const save = useCallback(
    async (overwrite = false) => {
      clearTimeout(timer.current);
      if (writing.current || !root) return;
      writing.current = true;
      setSt('saving');
      try {
        if (overwrite) {
          const cur = await api.workspace.read({ path: NOTES_PATH });
          hash.current = cur.ok ? cur.data.hash : null;
        }
        const sent = textRef.current;
        const r = await api.workspace.write({ path: NOTES_PATH, content: sent, expectedHash: hash.current });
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
      put(t);
      if (statusRef.current === 'conflict') return; // the user chooses how to resolve before anything is written
      setSt('dirty');
      clearTimeout(timer.current);
      timer.current = setTimeout(() => void save(), SAVE_DELAY);
    },
    [put, save, setSt],
  );

  // First load, and again when another project's folder is opened in this view.
  useEffect(() => {
    clearTimeout(timer.current);
    hash.current = null;
    put('');
    setSt('loading');
    if (root) void load();
  }, [root, load, put, setSt]);

  // The folder changed on disk (an agent or another tool edited the note): pick it up unless there are unsaved edits.
  useEffect(
    () =>
      api.events?.on('workspace:changed', () => {
        if (statusRef.current === 'saved' && !writing.current) void load();
      }),
    [api, load],
  );

  // Leaving the view (or closing the project) saves what is pending.
  useEffect(
    () => () => {
      if (statusRef.current === 'dirty') void save();
    },
    [save],
  );

  // Dictation: spoken words are spliced in at the caret where dictation began. Partial text is replaced as it improves,
  // final text is kept, and the accurate pass replaces the live text unless the note was edited since.
  const spot = useRef<{ before: string; after: string }>({ before: '', after: '' });
  const base = useRef('');
  const shown = useRef('');
  const apply = (spoken: string) => {
    const r = splice(spot.current.before, spot.current.after, spoken);
    shown.current = r.text;
    edit(r.text);
    requestAnimationFrame(() => {
      const el = area.current;
      if (el) el.setSelectionRange(r.caret, r.caret);
    });
  };
  const dictation = useDictation(api.voice, api.events, (kind, spoken) => {
    if (kind === 'refined') {
      const r = splice(spot.current.before, spot.current.after, spoken);
      if (textRef.current === shown.current) {
        shown.current = r.text;
        edit(r.text);
      }
      return;
    }
    const joined = base.current && !/\s$/.test(base.current) ? `${base.current} ${spoken}` : base.current + spoken;
    if (kind === 'final') base.current = `${joined} `;
    apply(joined);
  });

  const toggleDictation = () => {
    if (!dictation.listening) {
      const el = area.current;
      const s = el?.selectionStart ?? textRef.current.length;
      const e = el?.selectionEnd ?? s;
      spot.current = { before: textRef.current.slice(0, s), after: textRef.current.slice(e) };
      base.current = '';
      shown.current = textRef.current;
    }
    dictation.toggle();
  };

  if (!root) {
    return (
      <div className="notes-empty">
        <span className="notes-empty-icon" aria-hidden="true">
          <Icon name="fileText" />
        </span>
        <p className="notes-empty-title">No folder open</p>
        <p className="small muted">Open a folder to keep notes in the project.</p>
      </div>
    );
  }

  return (
    <div className="notes-page notepad">
      <div className="notes-toolbar">
        <span className="notes-file">
          <Icon name="fileText" />
          {NOTES_PATH}
        </span>
        <span className={`notes-status small ${status === 'saved' ? 'muted' : ''}`} role="status" data-status={status}>
          {status === 'saved' ? <Icon name="check" /> : null}
          {LABEL[status]}
        </span>
        <span className="notes-toolbar-end">
        {api.voice && (
          <button
            type="button"
            className={`icon-btn ghost${dictation.listening ? ' recording' : ''}`}
            aria-label={dictation.listening ? 'Stop dictation' : 'Dictate into notes'}
            aria-pressed={dictation.listening}
            title={dictation.listening ? 'Stop dictation (microphone is on)' : dictation.refining ? 'Improving the transcript…' : 'Dictate (on-device speech recognition)'}
            disabled={dictation.busy || status === 'loading' || status === 'conflict'}
            onClick={toggleDictation}
          >
            <Icon name="mic" />
          </button>
        )}
        </span>
      </div>
      {status === 'conflict' && (
        <div className="composer-note notepad-conflict" role="alert">
          <span>{NOTES_PATH} changed on disk since it was opened. Your text is kept here and has not been saved.</span>
          <button type="button" className="btn small" onClick={() => void save(true)}>
            Keep mine
          </button>
          <button type="button" className="btn small" onClick={() => void load()}>
            Load disk version
          </button>
        </div>
      )}
      {status === 'error' && error && (
        <p className="composer-note" role="alert">
          {error}{' '}
          <button type="button" className="btn small" onClick={() => void save()}>
            Retry
          </button>
        </p>
      )}
      {dictation.listening && (
        <div className="voice-strip" role="status" aria-label="Listening">
          <VoiceWave level={dictation.level} />
          <span className="muted small">Listening… tap the mic to stop</span>
        </div>
      )}
      <DictationNotes dictation={dictation} />
      <textarea
        ref={area}
        className="notepad-text"
        aria-label="Project notes"
        placeholder={`Start writing. Ideas, decisions, links: anything worth keeping.\n\nSaved automatically to ${NOTES_PATH} in this project${api.voice ? '. Use the microphone to dictate.' : '.'}`}
        value={text}
        maxLength={MAX_NOTE}
        readOnly={dictation.listening || status === 'loading'}
        spellCheck
        onChange={(e) => edit(e.target.value)}
        onBlur={() => {
          if (statusRef.current === 'dirty') void save();
        }}
      />
    </div>
  );
}
