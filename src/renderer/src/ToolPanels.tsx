// Tool extensions' panels, opened from the Extensions view: REST client (Thunder Client), Docker, SQLite (SQLTools)
// and Playwright tests. Everything runs in the main process on a direct click here; responses are shown as text.
import { scrubHeaders } from './rest-history';
import { useEffect, useMemo, useState } from 'react';
import type { ExtensionId } from '../../shared/extensions';
import { confirmDialog } from './ConfirmDialog';
import { useApi, useProjectId } from './project-api';
import { useActiveEditor } from './active-editor';
import { buildCommand, COMMAND_SETS, type CommandDef } from './command-sets';
import { requestRunCommand } from './sign-in';

export const TOOL_PANELS: readonly ExtensionId[] = ['restClient', 'docker', 'sqltools', 'playwrightTests', 'python', 'pylance', 'dart', 'flutter', 'reactNative', 'expo'];

export function ToolPanel({ id }: { id: ExtensionId }) {
  if (id === 'restClient') return <RestClient />;
  if (id === 'docker') return <DockerPanel />;
  if (id === 'sqltools') return <SqlPanel />;
  if (id === 'playwrightTests') return <PlaywrightPanel />;
  const set = COMMAND_SETS[id];
  return set ? <CommandsPanel id={id} commands={set} /> : null;
}

// ------------------------------------------------------------------------------------------------ REST client
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';
interface Saved {
  method: Method;
  url: string;
  headers: string;
  body: string;
}
const HISTORY_KEY = 'orbyte:rest-history';

const loadHistory = (): Saved[] => {
  try {
    const v = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '[]') as unknown;
    return Array.isArray(v) ? (v as Saved[]).slice(0, 30).map((h) => ({ ...h, headers: scrubHeaders(String(h.headers ?? '')) })) : [];
  } catch {
    return [];
  }
};
/** "Name: value" lines to header pairs. Pure. */
export function parseHeaderLines(text: string): { name: string; value: string }[] {
  return text
    .split(/\r?\n/)
    .map((l) => /^\s*([^:\s][^:]*):\s?(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ name: m[1]!.trim(), value: m[2]! }));
}
const pretty = (body: string, headers: { name: string; value: string }[]) => {
  const ct = headers.find((h) => h.name.toLowerCase() === 'content-type')?.value ?? '';
  if (/json/i.test(ct) || /^\s*[[{]/.test(body)) {
    try {
      return JSON.stringify(JSON.parse(body), null, 2);
    } catch {
      /* not JSON */
    }
  }
  return body;
};

function RestClient() {
  const api = useApi();
  const [req, setReq] = useState<Saved>({ method: 'GET', url: 'https://', headers: 'Accept: application/json', body: '' });
  const [history, setHistory] = useState<Saved[]>(loadHistory);
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<{ status: number; statusText: string; ms: number; size: number; headers: { name: string; value: string }[]; body: string; truncated: boolean } | null>(null);
  const [error, setError] = useState('');
  const [tab, setTab] = useState<'body' | 'headers'>('body');
  const send = async () => {
    setBusy(true);
    setError('');
    const r = await api.tools.http({ method: req.method, url: req.url.trim(), headers: parseHeaderLines(req.headers), ...(req.body && req.method !== 'GET' && req.method !== 'HEAD' ? { body: req.body } : {}) });
    setBusy(false);
    if (!r.ok) {
      setRes(null);
      setError(r.message || 'The request failed.');
      return;
    }
    setRes(r.data);
    const next = [{ ...req, headers: scrubHeaders(req.headers) }, ...history.filter((h) => !(h.method === req.method && h.url === req.url))].slice(0, 30);
    setHistory(next);
    localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
  };
  return (
    <div className="tool-panel rest" data-testid="tool-restClient">
      <form
        className="rest-line"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <select aria-label="Method" value={req.method} onChange={(e) => setReq({ ...req, method: e.target.value as Method })}>
          {(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const).map((m) => (
            <option key={m}>{m}</option>
          ))}
        </select>
        <input aria-label="URL" value={req.url} onChange={(e) => setReq({ ...req, url: e.target.value })} spellCheck={false} />
        <button type="submit" className="btn small primary" disabled={busy || !/^https?:\/\/.+/.test(req.url.trim())}>
          {busy ? 'Sending…' : 'Send'}
        </button>
      </form>
      <div className="rest-grid">
        <label>
          Headers <span className="muted">(one per line, Name: value)</span>
          <textarea rows={4} value={req.headers} spellCheck={false} onChange={(e) => setReq({ ...req, headers: e.target.value })} />
        </label>
        <label>
          Body
          <textarea rows={4} value={req.body} spellCheck={false} disabled={req.method === 'GET' || req.method === 'HEAD'} onChange={(e) => setReq({ ...req, body: e.target.value })} />
        </label>
      </div>
      {error ? <p role="alert" className="error">{error}</p> : null}
      {res ? (
        <section className="rest-res" aria-label="Response">
          <div className="rest-meta">
            <span className={`rest-status s${String(res.status)[0]}`}>
              {res.status} {res.statusText}
            </span>
            <span>{res.ms} ms</span>
            <span>{res.size < 1024 ? `${res.size} B` : `${(res.size / 1024).toFixed(1)} KB`}</span>
            {res.truncated ? <span className="muted">Shown up to 5 MB</span> : null}
            <span className="rest-tabs">
              <button type="button" aria-pressed={tab === 'body'} onClick={() => setTab('body')}>Body</button>
              <button type="button" aria-pressed={tab === 'headers'} onClick={() => setTab('headers')}>Headers ({res.headers.length})</button>
            </span>
          </div>
          <pre className="tool-pre">{tab === 'body' ? pretty(res.body, res.headers) : res.headers.map((h) => `${h.name}: ${h.value}`).join('\n')}</pre>
        </section>
      ) : null}
      {history.length ? (
        <details className="rest-history">
          <summary>History ({history.length})</summary>
          <ul>
            {history.map((h, i) => (
              <li key={i}>
                <button type="button" className="linklike" onClick={() => setReq(h)}>
                  <b>{h.method}</b> {h.url}
                </button>
              </li>
            ))}
          </ul>
          <button
            type="button"
            className="btn small"
            onClick={() => {
              setHistory([]);
              localStorage.removeItem(HISTORY_KEY);
            }}
          >
            Clear history
          </button>
        </details>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ Docker
type DockerItem = { id: string; name: string; image: string; state: string; status: string };
function DockerPanel() {
  const api = useApi();
  const [data, setData] = useState<{ available: boolean; error?: string | undefined; containers: DockerItem[]; images: DockerItem[] } | null>(null);
  const [out, setOut] = useState<{ title: string; text: string } | null>(null);
  const [busy, setBusy] = useState('');
  const load = () => void api.tools.dockerList().then((r) => setData(r.ok ? r.data : { available: true, error: r.message, containers: [], images: [] }));
  useEffect(load, [api]);
  const act = async (action: 'start' | 'stop' | 'restart' | 'logs' | 'rm' | 'rmi', it: DockerItem) => {
    if ((action === 'rm' || action === 'rmi') && !(await confirmDialog(`Remove ${action === 'rm' ? 'container' : 'image'} ${it.name || it.id.slice(0, 12)}? This cannot be undone.`, 'Remove'))) return;
    setBusy(`${action}:${it.id}`);
    const r = await api.tools.dockerAct({ action, id: it.id });
    setBusy('');
    const text = r.ok ? r.data.output : r.message;
    if (action === 'logs' || !r.ok || !r.data.ok) setOut({ title: `${action} ${it.name || it.id.slice(0, 12)}`, text: text || '(no output)' });
    load();
  };
  if (!data) return <p className="muted">Loading Docker…</p>;
  if (!data.available) return <p className="muted" data-testid="tool-docker">Docker was not found. Install Docker Desktop (or the docker CLI) and reopen this panel.</p>;
  return (
    <div className="tool-panel" data-testid="tool-docker">
      <div className="tool-bar">
        <button type="button" className="btn small ghost" onClick={load}>Refresh</button>
      </div>
      {data.error ? <p role="alert" className="error">{data.error}</p> : null}
      <h4>Containers ({data.containers.length})</h4>
      <table className="tool-table">
        <tbody>
          {data.containers.map((c) => (
            <tr key={c.id}>
              <td><span className={`dot ${c.state === 'running' ? 'on' : ''}`} aria-hidden="true" /> {c.name}</td>
              <td className="muted">{c.image}</td>
              <td className="muted">{c.status}</td>
              <td className="tool-actions">
                {c.state === 'running' ? (
                  <>
                    <button type="button" className="linklike" disabled={!!busy} onClick={() => void act('stop', c)}>Stop</button>
                    <button type="button" className="linklike" disabled={!!busy} onClick={() => void act('restart', c)}>Restart</button>
                  </>
                ) : (
                  <button type="button" className="linklike" disabled={!!busy} onClick={() => void act('start', c)}>Start</button>
                )}
                <button type="button" className="linklike" disabled={!!busy} onClick={() => void act('logs', c)}>Logs</button>
                <button type="button" className="linklike danger" disabled={!!busy || c.state === 'running'} onClick={() => void act('rm', c)}>Remove</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <h4>Images ({data.images.length})</h4>
      <table className="tool-table">
        <tbody>
          {data.images.map((i) => (
            <tr key={i.id}>
              <td>{i.name}</td>
              <td className="muted">{i.status}</td>
              <td className="tool-actions">
                <button type="button" className="linklike danger" disabled={!!busy} onClick={() => void act('rmi', i)}>Remove</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {out ? (
        <section aria-label="Docker output">
          <div className="tool-bar">
            <strong>{out.title}</strong>
            <button type="button" className="linklike" onClick={() => setOut(null)}>Close</button>
          </div>
          <pre className="tool-pre">{out.text}</pre>
        </section>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ SQLite
function SqlPanel() {
  const api = useApi();
  const [files, setFiles] = useState<string[] | null>(null);
  const [file, setFile] = useState('');
  const [sql, setSql] = useState('');
  const [res, setRes] = useState<{ columns: string[]; rows: (string | number | null)[][]; truncated: boolean; tables: string[] } | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    void api.workspace.files().then((r) => setFiles(r.ok ? r.data.files.filter((f) => /\.(db|sqlite3?|db3)$/i.test(f)).slice(0, 200) : []));
  }, [api]);
  const runSql = async (f: string, q: string | null) => {
    setError('');
    const r = await api.tools.sql({ path: f, sql: q });
    if (!r.ok) return setError(r.message || 'The query failed.');
    setRes(r.data);
  };
  if (!files) return <p className="muted">Looking for databases…</p>;
  return (
    <div className="tool-panel" data-testid="tool-sqltools">
      {files.length === 0 ? <p className="muted">No SQLite databases (.db, .sqlite) in this project.</p> : null}
      {files.length ? (
        <div className="tool-bar">
          <select
            aria-label="Database"
            value={file}
            onChange={(e) => {
              setFile(e.target.value);
              setRes(null);
              if (e.target.value) void runSql(e.target.value, null);
            }}
          >
            <option value="">Choose a database…</option>
            {files.map((f) => (
              <option key={f}>{f}</option>
            ))}
          </select>
          <span className="muted">Opened read-only</span>
        </div>
      ) : null}
      {file && res ? (
        <>
          <div className="sql-tables">
            {res.tables.map((t) => (
              <button
                key={t}
                type="button"
                className="chip"
                onClick={() => {
                  const q = `SELECT * FROM "${t.replace(/"/g, '""')}" LIMIT 200;`;
                  setSql(q);
                  void runSql(file, q);
                }}
              >
                {t}
              </button>
            ))}
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void runSql(file, sql);
            }}
          >
            <textarea aria-label="SQL" rows={4} value={sql} spellCheck={false} onChange={(e) => setSql(e.target.value)} placeholder="SELECT …" />
            <button type="submit" className="btn small primary" disabled={!sql.trim()}>Run</button>
          </form>
        </>
      ) : null}
      {error ? <p role="alert" className="error">{error}</p> : null}
      {res && res.columns.length ? (
        <div className="sheet-scroll">
          <table className="sheet-table">
            <thead>
              <tr>{res.columns.map((c) => <th key={c} scope="col">{c}</th>)}</tr>
            </thead>
            <tbody>
              {res.rows.map((r, i) => (
                <tr key={i}>{r.map((v, j) => <td key={j} className={typeof v === 'number' ? 'num' : undefined}>{v === null ? <span className="muted">NULL</span> : String(v)}</td>)}</tr>
              ))}
            </tbody>
          </table>
          {res.truncated ? <p className="muted small">Showing the first 1,000 rows.</p> : null}
        </div>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ Playwright tests
type PwTest = { file: string; line: number; title: string; status?: string | undefined; error?: string | undefined; ms?: number | undefined };
function PlaywrightPanel() {
  const api = useApi();
  const [tests, setTests] = useState<PwTest[] | null>(null);
  const [state, setState] = useState<{ available: boolean; error?: string | undefined } | null>(null);
  const [running, setRunning] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const merge = (list: PwTest[], results: PwTest[]) => list.map((t) => results.find((r) => r.file === t.file && r.line === t.line && r.title === t.title) ?? t);
  const list = async () => {
    const r = await api.tools.playwright({ list: true });
    if (!r.ok) return setState({ available: true, error: r.message });
    setState(r.data);
    setTests(r.data.tests);
  };
  useEffect(() => void list(), [api]); // eslint-disable-line react-hooks/exhaustive-deps
  const runTests = async (key: string, target: { file?: string; line?: number }) => {
    setRunning(key);
    const r = await api.tools.playwright({ list: false, ...target });
    setRunning('');
    if (!r.ok || r.data.error) return setState({ available: true, error: r.ok ? r.data.error : r.message });
    setTests((cur) => merge(cur ?? [], r.data.tests));
  };
  const byFile = useMemo(() => {
    const m = new Map<string, PwTest[]>();
    for (const t of tests ?? []) m.set(t.file, [...(m.get(t.file) ?? []), t]);
    return [...m];
  }, [tests]);
  if (!state) return <p className="muted">Listing tests…</p>;
  if (!state.available) return <p className="muted" data-testid="tool-playwrightTests">@playwright/test is not installed in this project (node_modules/@playwright/test).</p>;
  const counts = (tests ?? []).reduce((a, t) => ({ ...a, [t.status ?? 'none']: (a[t.status ?? 'none'] ?? 0) + 1 }), {} as Record<string, number>);
  return (
    <div className="tool-panel" data-testid="tool-playwrightTests">
      <div className="tool-bar">
        <button type="button" className="btn small primary" disabled={!!running} onClick={() => void runTests('all', {})}>{running === 'all' ? 'Running…' : 'Run all'}</button>
        <button type="button" className="btn small ghost" disabled={!!running} onClick={() => void list()}>Refresh</button>
        <span className="muted">
          {tests?.length ?? 0} tests{counts['passed'] ? ` · ${counts['passed']} passed` : ''}{counts['failed'] ? ` · ${counts['failed']} failed` : ''}
        </span>
      </div>
      {state.error ? <p role="alert" className="error">{state.error}</p> : null}
      {byFile.map(([file, ts]) => (
        <section key={file} className="pw-file">
          <div className="tool-bar">
            <strong>{file}</strong>
            <button type="button" className="linklike" disabled={!!running} onClick={() => void runTests(file, { file })}>{running === file ? 'Running…' : 'Run file'}</button>
          </div>
          <ul className="pw-tests">
            {ts.map((t) => {
              const key = `${t.file}:${t.line}:${t.title}`;
              return (
                <li key={key} data-status={t.status ?? 'none'}>
                  <span className="pw-status" aria-label={t.status ?? 'not run'}>{t.status === 'passed' ? '✓' : t.status === 'failed' || t.status === 'timedOut' ? '✗' : t.status === 'skipped' ? '–' : '○'}</span>
                  <button type="button" className="linklike pw-title" onClick={() => setOpen(open === key ? null : key)}>{t.title}</button>
                  {t.ms !== undefined ? <span className="muted">{t.ms} ms</span> : null}
                  <button type="button" className="linklike" disabled={!!running} onClick={() => void runTests(key, { file: t.file, line: t.line })}>{running === key ? 'Running…' : 'Run'}</button>
                  {open === key && t.error ? <pre className="tool-pre pw-error">{t.error}</pre> : null}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ Language and mobile commands
const PY_KEY = 'orbyte:python-interpreter';
function CommandsPanel({ id, commands }: { id: ExtensionId; commands: readonly CommandDef[] }) {
  const projectId = useProjectId();
  const active = useActiveEditor(projectId);
  const file = active?.path ?? null;
  const [python, setPython] = useState(() => localStorage.getItem(PY_KEY) ?? 'python');
  const usesPy = commands.some((c) => c.cmd.includes('{py}'));
  return (
    <div className="tool-panel" data-testid={`tool-${id}`}>
      <p className="muted small">Each button types the command into this project’s Terminal; you see it run there and can stop it.</p>
      {usesPy ? (
        <label className="tool-bar">
          Python
          <select
            aria-label="Python interpreter"
            value={python}
            onChange={(e) => {
              setPython(e.target.value);
              localStorage.setItem(PY_KEY, e.target.value);
            }}
          >
            <option value="python">python (PATH)</option>
            <option value="py">py (Windows launcher)</option>
            <option value="python3">python3</option>
            <option value=".venv\Scripts\python.exe">.venv (Windows)</option>
            <option value=".venv/bin/python">.venv (macOS/Linux)</option>
          </select>
        </label>
      ) : null}
      <ul className="cmd-list">
        {commands.map((c) => {
          const line = buildCommand(c, file, python);
          return (
            <li key={c.label}>
              <button type="button" className="btn small" disabled={!line} onClick={() => line && requestRunCommand(line)}>
                {c.label}
              </button>
              <code className="muted">{line ?? `Open a .${c.fileExt?.[0]} file first`}</code>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
