// Title-bar and status-bar items that read workspace state (branch, open file).
import { Icon } from './icons';
import type { WorkspaceStore } from './workspace-store';

const LANGUAGES: Record<string, string> = {
  ts: 'TypeScript',
  tsx: 'TypeScript React',
  js: 'JavaScript',
  jsx: 'JavaScript React',
  mjs: 'JavaScript',
  cjs: 'JavaScript',
  json: 'JSON',
  md: 'Markdown',
  css: 'CSS',
  html: 'HTML',
  py: 'Python',
  rs: 'Rust',
  go: 'Go',
  yml: 'YAML',
  yaml: 'YAML',
  toml: 'TOML',
  sh: 'Shell',
  ps1: 'PowerShell',
};

export function languageOf(path: string): string {
  const ext = /\.([^./\\]+)$/.exec(path)?.[1]?.toLowerCase();
  return (ext && LANGUAGES[ext]) || 'Plain Text';
}

export function WorkspaceTitle({ useWs }: { useWs: WorkspaceStore }) {
  const info = useWs((s) => s.info);
  return (
    <button
      type="button"
      className="title-pill"
      aria-label={info ? `${info.name}: open a file` : 'Open a file'}
      title={info?.root ? `${info.root}: open a file (Ctrl+P)` : 'Open a file (Ctrl+P)'}
      onClick={() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, bubbles: true }))}
    >
      <Icon name="search" />
      <span title={info ? 'Search files' : 'No folder open'}>{info ? 'Search files' : 'No folder open'}</span>
      <kbd>Ctrl+P</kbd>
    </button>
  );
}

export function BranchChip({ useWs }: { useWs: WorkspaceStore }) {
  const git = useWs((s) => s.git);
  const info = useWs((s) => s.gitInfo);
  if (!git?.isRepo || !git.branch) return null;
  return (
    <span className="branch-chip" title={`Git branch ${git.branch}`}>
      <Icon name="gitBranch" />
      {git.branch}
      {info && (info.ahead > 0 || info.behind > 0) && <span className="branch-sync" title="Commits to push / to pull">{` ↓${info.behind} ↑${info.ahead}`}</span>}
    </span>
  );
}

export function FileStatus({ useWs }: { useWs: WorkspaceStore }) {
  const file = useWs((s) => s.file);
  const cursor = useWs((s) => s.cursor);
  if (!file) return null;
  return (
    <>
      {cursor && <span>{`Ln ${cursor.line}, Col ${cursor.col}`}</span>}
      <span className="status-low">{languageOf(file.path)}</span>
      <span className="status-low">{file.eol === 'crlf' ? 'CRLF' : 'LF'}</span>
    </>
  );
}
