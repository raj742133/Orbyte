// Quick open (Ctrl+P) and Search in files (Ctrl+Shift+F). One overlay, two modes. Results come from the main process;
// file names and matched text are untrusted and rendered as plain text only.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { OrbyteApi } from '../../shared/ipc/api';
import type { WorkspaceStore } from './workspace-store';

type Mode = 'files' | 'search';
interface Hit {
  path: string;
  line?: number;
  text?: string;
}

/** Subsequence score: higher is better, -1 = no match. Rewards basename hits, consecutive runs and word starts. */
export function fuzzyScore(path: string, query: string): number {
  const p = path.toLowerCase();
  const q = query.toLowerCase().replace(/\s+/g, '');
  if (!q) return 0;
  const base = p.lastIndexOf('/') + 1;
  let score = 0;
  let pi = 0;
  let prev = -2;
  for (const ch of q) {
    const at = p.indexOf(ch, pi);
    if (at < 0) return -1;
    score += at === prev + 1 ? 8 : 1;
    if (at === base || /[/._-]/.test(p[at - 1] ?? '')) score += 6;
    if (at >= base) score += 2;
    prev = at;
    pi = at + 1;
  }
  if (p.slice(base).includes(q)) score += 30;
  return score - p.length / 100;
}

export function Finder({ useWs, api }: { useWs: WorkspaceStore; api: OrbyteApi }) {
  const [mode, setMode] = useState<Mode | null>(null);
  const [query, setQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [all, setAll] = useState<string[]>([]);
  const [found, setFound] = useState<Hit[]>([]);
  const [note, setNote] = useState('');
  const [sel, setSel] = useState(0);
  const seq = useRef(0);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      const next: Mode | null = k === 'p' && !e.shiftKey ? 'files' : k === 'f' && e.shiftKey ? 'search' : null;
      if (!next) return;
      e.preventDefault();
      e.stopPropagation();
      if (!useWs.getState().info) return;
      setQuery('');
      setFound([]);
      setNote('');
      setSel(0);
      setMode(next);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [useWs]);

  // Quick open: load the file list each time it opens, so it reflects creates, renames and agent changes.
  useEffect(() => {
    if (mode !== 'files') return;
    const my = ++seq.current;
    void api.workspace.files().then((r) => {
      if (my !== seq.current) return;
      if (r.ok) {
        setAll(r.data.files);
        setNote(r.data.truncated ? 'Only the first files are listed.' : '');
      } else setNote(r.message);
    });
  }, [mode, api]);

  // Search: debounced, and a newer query supersedes an older one.
  useEffect(() => {
    if (mode !== 'search') return;
    const my = ++seq.current;
    if (!query.trim()) {
      setFound([]);
      setNote('');
      return;
    }
    const t = setTimeout(() => {
      void api.workspace.search({ query, caseSensitive }).then((r) => {
        if (my !== seq.current) return;
        if (r.ok) {
          setFound(r.data.matches);
          setNote(r.data.matches.length ? (r.data.truncated ? 'Showing the first matches.' : '') : 'No results.');
        } else setNote(r.message);
        setSel(0);
      });
    }, 250);
    return () => clearTimeout(t);
  }, [mode, query, caseSensitive, api]);

  useEffect(() => {
    if (mode) requestAnimationFrame(() => input.current?.focus());
  }, [mode]);

  const hits: Hit[] = useMemo(() => {
    if (mode === 'search') return found;
    return all
      .map((path) => ({ path, s: fuzzyScore(path, query) }))
      .filter((x) => x.s >= 0)
      .sort((a, b) => b.s - a.s || a.path.localeCompare(b.path))
      .slice(0, 50)
      .map((x) => ({ path: x.path }));
  }, [mode, all, found, query]);

  const close = () => {
    seq.current++;
    setMode(null);
  };
  const choose = (h: Hit | undefined) => {
    if (!h) return;
    close();
    void useWs.getState().openAt(h.path, h.line);
  };

  if (!mode) return null;
  const idx = Math.min(sel, Math.max(0, hits.length - 1));
  return (
    <div className="finder-backdrop" onMouseDown={close}>
      <div className="finder" role="dialog" aria-label={mode === 'files' ? 'Quick open' : 'Search in files'} onMouseDown={(e) => e.stopPropagation()}>
        <div className="finder-bar">
          <input
            ref={input}
            className="finder-input"
            role="combobox"
            aria-expanded="true"
            aria-controls="finder-list"
            aria-label={mode === 'files' ? 'Go to file' : 'Search text'}
            placeholder={mode === 'files' ? 'Go to file by name' : 'Search in files'}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSel(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                close();
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSel(Math.min(idx + 1, hits.length - 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSel(Math.max(idx - 1, 0));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                choose(hits[idx]);
              }
            }}
          />
          {mode === 'search' && (
            <label className="finder-case" title="Match case">
              <input type="checkbox" checked={caseSensitive} onChange={(e) => setCaseSensitive(e.target.checked)} />
              Aa
            </label>
          )}
        </div>
        <ul className="finder-list" id="finder-list" role="listbox" aria-label="Results">
          {hits.map((h, i) => (
            <li
              key={`${h.path}:${h.line ?? 0}`}
              role="option"
              aria-selected={i === idx}
              className="finder-item"
              onMouseMove={() => setSel(i)}
              onClick={() => choose(h)}
            >
              <span className="finder-name">{h.line ? `${h.path}:${h.line}` : h.path.slice(h.path.lastIndexOf('/') + 1)}</span>
              <span className="finder-sub">{h.line ? h.text : h.path.includes('/') ? h.path.slice(0, h.path.lastIndexOf('/')) : ''}</span>
            </li>
          ))}
        </ul>
        {(note || (mode === 'files' && !hits.length)) && (
          <div className="finder-note" role="status">
            {note || 'No matching files.'}
          </div>
        )}
      </div>
    </div>
  );
}
