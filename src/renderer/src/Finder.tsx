// Quick open (Ctrl+P) and Search in files (Ctrl+Shift+F). One overlay, two modes. Results come from the main process;
// file names and matched text are untrusted and rendered as plain text only.
import { useEffect, useMemo, useRef, useState } from 'react';
import { requestResume } from './AssistantPane';
import { showEditor } from './show-editor';
import type { OrbyteApi } from '../../shared/ipc/api';
import type { WorkspaceStore } from './workspace-store';
import { openChat, useProjects } from './projects-context';
import { scopedApi } from './project-api';

type Mode = 'files' | 'search';
interface Hit {
  path: string;
  /** Shown first when nothing is typed: an open or recently closed tab. */
  recent?: boolean;
  line?: number;
  text?: string;
  /** Set for a chat match (Ctrl+P also finds chats in every open project by title). */
  chat?: { projectId: string; taskId: string; project: string };
  /** A match in a chat's message text rather than its title. */
  said?: boolean;
  /** A match in a Claude Code session of that folder (also one started outside Orbyte); opening it resumes it in the Terminal. */
  ext?: string;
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
  const projects = useProjects();
  const openKey = useWs((s) => s.tabs.map((t) => t.path).join('\n'));
  const openTabs = useMemo(() => openKey.split('\n').filter(Boolean), [openKey]);
  const closedTabs = useWs((s) => s.closed);
  const activePath = useWs((s) => s.file?.path ?? null);
  // Message text matches across every open folder's chats (Ctrl+P), fetched after a short pause in typing.
  const [said, setSaid] = useState<Hit[]>([]);
  useEffect(() => {
    const q = query.trim();
    if (mode !== 'files' || q.length < 2 || !projects) {
      setSaid([]);
      return;
    }
    let live = true;
    const t = setTimeout(() => {
      void Promise.all(
        projects.list.filter((p) => p.name !== null).map(async (p) => {
          const api = scopedApi(window.orbyte, p.id);
          const [r, x] = await Promise.all([api.tasks.search({ query: q }).catch(() => null), api.tasks.searchExternal?.({ query: q }).catch(() => null)]);
          const mine: Hit[] = r && r.ok ? r.data.map((h) => ({ path: h.snippet, chat: { projectId: p.id, taskId: h.taskId, project: projects.labelOf(p.id) }, said: true })) : [];
          const outside: Hit[] = x && x.ok ? x.data.map((h) => ({ path: h.snippet, chat: { projectId: p.id, taskId: `ext:${h.id}`, project: `${projects.labelOf(p.id)} · ${h.title}` }, said: true, ext: h.id })) : [];
          return [...mine, ...outside];
        }),
      ).then((rows) => live && setSaid(rows.flat().slice(0, 12)));
    }, 200);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [mode, query, projects]);

  // Quick open also looks inside the files (3+ characters), so one box finds files, chats, what was said and text in code.
  const [inFiles, setInFiles] = useState<Hit[]>([]);
  const apiRef = useRef(api);
  apiRef.current = api;
  useEffect(() => {
    const q = query.trim();
    if (mode !== 'files' || q.length < 3) {
      setInFiles([]);
      return;
    }
    let live = true;
    const t = setTimeout(() => {
      void apiRef.current.workspace.search({ query: q, caseSensitive: false }).then((r) => {
        if (live && r.ok) setInFiles(r.data.matches.slice(0, 15));
      });
    }, 300);
    return () => {
      live = false;
      clearTimeout(t);
    };
    // The api object may be rebuilt on a re-render; that must not restart the pause before searching.
  }, [mode, query]);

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
    const chats: Hit[] = !query.trim() || !projects
      ? []
      : Object.entries(projects.chats)
          .flatMap(([pid, rows]) => (rows ?? []).map((t) => ({ pid, t, title: t.title || `Task ${t.id.slice(0, 8)}` })))
          .map((x) => ({ ...x, s: fuzzyScore(x.title, query) }))
          .filter((x) => x.s >= 0)
          .sort((a, b) => b.s - a.s)
          .slice(0, 6)
          .map((x) => ({ path: x.title, chat: { projectId: x.pid, taskId: x.t.id, project: projects.labelOf(x.pid) } }));
    const titled = new Set(chats.map((c) => c.chat!.taskId));
    if (!query.trim()) {
      // Nothing typed yet: recently used files first (open tabs, the active one last, then recently closed), then the rest.
      const recent = [...new Set([...closedTabs].reverse().concat(openTabs))].filter((p) => p !== activePath && all.includes(p));
      const rest = all.filter((p) => !recent.includes(p) && p !== activePath).sort((a, b) => a.localeCompare(b));
      return recent.concat(rest).slice(0, 50).map((path, i) => ({ path, ...(i < recent.length ? { recent: true } : {}) }));
    }
    return chats.concat(said.filter((h) => !titled.has(h.chat!.taskId)), all
      .map((path) => ({ path, s: fuzzyScore(path, query) }))
      .filter((x) => x.s >= 0)
      .sort((a, b) => b.s - a.s || a.path.localeCompare(b.path))
      .slice(0, 50)
      .map((x) => ({ path: x.path })), inFiles);
  }, [mode, all, found, query, projects, said, inFiles, openTabs, closedTabs, activePath]);

  const close = () => {
    seq.current++;
    setMode(null);
  };
  const choose = (h: Hit | undefined) => {
    if (!h) return;
    close();
    if (h.ext && h.chat) {
      projects?.select(h.chat.projectId);
      const id = h.ext;
      requestAnimationFrame(() => requestResume(id));
      return;
    }
    if (h.chat) {
      projects?.select(h.chat.projectId);
      openChat(h.chat.projectId, h.chat.taskId);
      return;
    }
    void useWs.getState().openAt(h.path, h.line).then(showEditor);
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
            placeholder={mode === 'files' ? 'Search files, chats and code' : 'Search in files'}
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
              key={h.chat ? `${h.said ? 'said' : 'chat'}:${h.chat.taskId}` : `${h.path}:${h.line ?? 0}`}
              role="option"
              aria-selected={i === idx}
              className="finder-item"
              onMouseMove={() => setSel(i)}
              onClick={() => choose(h)}
            >
              <span className="finder-name">{h.chat ? <><span className="finder-kind">{h.ext ? 'Claude Code' : h.said ? 'Message' : 'Chat'}</span> {h.path}</> : h.recent ? <><span className="finder-kind">Recent</span> {h.path.slice(h.path.lastIndexOf('/') + 1)}</> : h.line ? `${h.path}:${h.line}` : h.path.slice(h.path.lastIndexOf('/') + 1)}</span>
              <span className="finder-sub">{h.chat ? h.chat.project : h.line ? h.text : h.path.includes('/') ? h.path.slice(0, h.path.lastIndexOf('/')) : ''}</span>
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
