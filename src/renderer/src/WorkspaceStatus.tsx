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
    <span className="title-pill" title={info?.root}>
      <Icon name="folder" />
      <span>{info ? info.name : 'No folder open'}</span>
    </span>
  );
}

export function BranchChip({ useWs }: { useWs: WorkspaceStore }) {
  const git = useWs((s) => s.git);
  if (!git?.isRepo || !git.branch) return null;
  return (
    <span className="branch-chip" title={`Git branch ${git.branch}`}>
      <Icon name="gitBranch" />
      {git.branch}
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
      <span>{languageOf(file.path)}</span>
      <span>{file.eol === 'crlf' ? 'CRLF' : 'LF'}</span>
    </>
  );
}
