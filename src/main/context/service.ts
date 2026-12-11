// OUC-1 ContextService: sole owner of `.orbyte/context/`. Approval state lives in SQLite, never in the repository.
// Every write: per-project mutex, redaction, size cap, compare-and-swap on the base hash, intent row for crash recovery.
import { createHash, randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { AppError } from '../errors';
import type { Redactor } from '../redact';
import type { Workspace } from '../workspace';
import {
  CONTEXT_DIR,
  CONTEXT_FILES,
  ContextManifest,
  DIGEST_BUDGET,
  FILE_BUDGETS,
  MAX_CONTENT_BYTES,
  PROPOSAL_RETENTION_MS,
  SNAPSHOTS_PER_FILE,
  type ContextFileName,
  type ContextInjection,
  type ContextProposal,
  type ContextProposalSource,
  type ContextReadResult,
  type ContextStatus,
} from '../../shared/schemas/context';
import { buildDigest } from './injection';
import { extractDraft, withInbox } from './draft';
import { BLOCK_BEGIN, BLOCK_END, CLAUDE_IMPORT_LINE, planAgentsBlock, planClaudeImport, removeAgentsBlock } from './projection';

const MANIFEST = `${CONTEXT_DIR}/context-manifest.json`;
const rel = (name: string) => `${CONTEXT_DIR}/${name}`;
const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const lf = (s: string) => s.replace(/\r\n/g, '\n');

export interface ContextDeps {
  db: DatabaseSync;
  redactor: Redactor;
  now?: () => number;
}

export interface HandoffInput {
  text: string;
  from: string;
}

/** Targets whose behaviour was observed live. Unlisted tools still see AGENTS.md but are not claimed to work. */
export const PROJECTION_VERIFIED: Record<string, { cliVersion: string; checkedOn: string }> = {
  'claude-code': { cliVersion: '2.1.325', checkedOn: '2026-11-17' },
};

export interface ProjectionItem {
  target: 'agents' | 'claude';
  path: string;
  mode: 'create' | 'append' | 'replace' | 'noop' | 'none';
  beforeSha: string | null;
  diff: string;
  conflict: string | null;
}
export interface ProjectionPlan {
  items: ProjectionItem[];
  verified: Record<string, { cliVersion: string; checkedOn: string }>;
}

export interface OutsideChanges {
  /** Files modified after the last approved memory change. Orbyte's own edits count too; the cause is not claimed. */
  changed: number;
  since: number | null;
  truncated: boolean;
}

const IMPORT_MARK = /<!-- orbyte:imported (AGENTS\.md|CLAUDE\.md) ([0-9a-f]{16}) -->/;
const IMPORT_END = '<!-- orbyte:imported-end -->';

/** Source text without Orbyte's own additions (the managed block, the @AGENTS.md line), so only the user's edits count as drift. */
export function normSource(text: string): string {
  let t = text.replace(/\r\n/g, '\n');
  const b = t.indexOf(BLOCK_BEGIN);
  const e = t.indexOf(BLOCK_END);
  if (b >= 0 && e > b) t = t.slice(0, b) + t.slice(e + BLOCK_END.length);
  return t
    .split('\n')
    .filter((l) => l.trim() !== CLAUDE_IMPORT_LINE)
    .join('\n')
    .trim();
}
const srcSha = (text: string) => createHash('sha256').update(normSource(text)).digest('hex').slice(0, 16);
export const importSection = (src: string, text: string) => `## Imported from ${src} (review before approving)\n<!-- orbyte:imported ${src} ${srcSha(text)} -->\n${normSource(text).slice(0, 3000)}\n${IMPORT_END}\n`;

/** Replaces the imported section of PROJECT.md (marker to end marker) with a fresh one. Null when PROJECT.md has no importable section. */
export function replaceImported(project: string, src: string, text: string): string | null {
  const m = IMPORT_MARK.exec(project);
  const end = project.indexOf(IMPORT_END);
  if (!m || end < m.index) return null;
  const start = project.lastIndexOf('## Imported from', m.index);
  if (start < 0) return null;
  return project.slice(0, start) + importSection(src, text) + project.slice(end + IMPORT_END.length).replace(/^\n/, '');
}

export interface ContextService {
  /** Latest derived handoff for CLIs started outside Orbyte. Local, git-ignored, never injected. */
  handoffWrite(ws: Workspace, text: string): Promise<void>;
  /**
   * Records facts Orbyte itself observed (task finished, provider used, files changed) in a bounded block of STATE.md.
   * Only Orbyte-generated text goes through here; model text still needs approval. No-op when memory is off or STATE.md was edited outside Orbyte.
   */
  observe(ws: Workspace, facts: string[], taskId?: string): Promise<boolean>;
  /** Turns notes left in local/INBOX.md into a pending proposal. Never injected, never auto-approved. Null when nothing new. */
  inboxIngest(ws: Workspace): Promise<ContextProposal | null>;
  outside(ws: Workspace): Promise<OutsideChanges>;
  /** A model reply's fenced block becomes a pending STATE.md proposal (source 'model'). */
  draftFromReply(ws: Workspace, reply: string): Promise<ContextProposal>;
  projectionPlan(ws: Workspace): Promise<ProjectionPlan>;
  /** Writes one planned item, only if the file is still exactly what the user saw. */
  projectionApply(ws: Workspace, req: { target: 'agents' | 'claude'; beforeSha: string | null }): Promise<ProjectionItem>;
  projectionRemove(ws: Workspace): Promise<ProjectionItem>;
  status(ws: Workspace): Promise<ContextStatus>;
  read(ws: Workspace, file: ContextFileName): Promise<ContextReadResult>;
  init(ws: Workspace, opts?: { seedFromExisting?: boolean; refreshFromExisting?: boolean }): Promise<{ projectId: string; proposals: ContextProposal[] }>;
  propose(ws: Workspace, req: { file: ContextFileName; content: string; baseSha: string | null; source: ContextProposalSource; taskId?: string }): Promise<ContextProposal>;
  decide(ws: Workspace, req: { proposalId: string; decision: 'approve' | 'reject'; editedContent?: string }): Promise<ContextProposal>;
  restore(ws: Workspace, req: { file: ContextFileName; sha256: string }): Promise<ContextProposal>;
  proposals(ws: Workspace): Promise<ContextProposal[]>;
  history(ws: Workspace, file: ContextFileName): Promise<{ sha256: string; approvedAt: number; source: string; current: boolean }[]>;
  disable(ws: Workspace): Promise<void>;
  remove(ws: Workspace): Promise<void>;
  /** What a run would be given. Never throws for a missing or broken setup: it returns an empty digest with a flag. */
  buildInjection(ws: Workspace, opts: { budget?: number; handoff?: HandoffInput | null }): Promise<ContextInjection>;
}

/** Line diff (LCS) of two texts, for review. */
export function lineDiff(before: string, after: string): string {
  const a = lf(before).split('\n');
  const b = lf(after).split('\n');
  const n = a.length;
  const m = b.length;
  if (n * m > 4_000_000) return `(diff too large to show: ${n} lines before, ${m} after)`;
  const t: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) t[i]![j] = a[i] === b[j] ? t[i + 1]![j + 1]! + 1 : Math.max(t[i + 1]![j]!, t[i]![j + 1]!);
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push(`  ${a[i]}`);
      i++;
      j++;
    } else if (t[i + 1]![j]! >= t[i]![j + 1]!) out.push(`- ${a[i++]}`);
    else out.push(`+ ${b[j++]}`);
  }
  while (i < n) out.push(`- ${a[i++]}`);
  while (j < m) out.push(`+ ${b[j++]}`);
  return out.join('\n');
}

const DECISION_HEAD = /^### D-(\d+)\s*·\s*([^·\n]*?)\s*·\s*(\w+)\s*$/;

function decisionEntries(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const p of lf(text).split(/^(?=### D-\d+)/m)) {
    const first = p.split('\n', 1)[0]!;
    const m = DECISION_HEAD.exec(first);
    if (m) out.set(m[1]!, p.replace(first, first.replace(/\s*·\s*\w+\s*$/, '')).trim());
  }
  return out;
}

/** Approved decision text is immutable: an edit may add entries and flip an entry's status, nothing else. */
export function validateDecisionsEdit(base: string, next: string): string | null {
  const before = decisionEntries(base);
  const after = decisionEntries(next);
  for (const [id, body] of before) {
    if (!after.has(id)) return `Decision D-${id} cannot be removed; mark it superseded instead.`;
    if (after.get(id) !== body) return `Decision D-${id} cannot be edited; add a new decision that supersedes it.`;
  }
  return null;
}

/** Next free decision number, zero-padded to four digits. */
export function nextDecisionId(text: string): string {
  let max = 0;
  for (const id of decisionEntries(text).keys()) max = Math.max(max, Number(id));
  return `D-${String(max + 1).padStart(4, '0')}`;
}

const OBSERVED_OPEN = '<!-- orbyte:observed -->';
const OBSERVED_CLOSE = '<!-- /orbyte:observed -->';
const OBSERVED_LINE_MAX = 200;
const OBSERVED_KEEP = 6;

/** A model draft replaces STATE.md whole, so keep Orbyte's own block: drop any block the draft carries (it could be forged or stale) and re-append the one on disk. */
export function carryObserved(draft: string, current: string): string {
  const cut = (x: string): string => {
    const a = x.indexOf(OBSERVED_OPEN);
    const b = a >= 0 ? x.indexOf(OBSERVED_CLOSE, a) : -1;
    if (!(a >= 0 && b > a)) return x;
    return `${x.slice(0, a)}${x.slice(b + OBSERVED_CLOSE.length)}`.replace(/\s+$/, '') + NL;
  };
  const NL = String.fromCharCode(10);
  const a = current.indexOf(OBSERVED_OPEN);
  const b = a >= 0 ? current.indexOf(OBSERVED_CLOSE, a) : -1;
  const base = cut(draft);
  if (!(a >= 0 && b > a)) return base;
  return base.replace(/\s+$/, '') + NL + NL + current.slice(a, b + OBSERVED_CLOSE.length) + NL;
}

/** Puts new observed lines at the top of the Orbyte-owned block in STATE.md (newest first, bounded). Text outside the block is never touched. */
export function withObserved(state: string, lines: string[]): string {
  const a = state.indexOf(OBSERVED_OPEN);
  const b = a >= 0 ? state.indexOf(OBSERVED_CLOSE, a) : -1;
  const old = a >= 0 && b > a ? state.slice(a + OBSERVED_OPEN.length, b).split('\n').map((l) => l.trim()).filter((l) => l.startsWith('- ')) : [];
  const merged = [...lines, ...old.filter((l) => !lines.includes(l))].slice(0, OBSERVED_KEEP);
  const block = `${OBSERVED_OPEN}\n## Observed by Orbyte (automatic, newest first)\n${merged.join('\n')}\n${OBSERVED_CLOSE}`;
  if (a >= 0 && b > a) return state.slice(0, a) + block + state.slice(b + OBSERVED_CLOSE.length);
  return `${state.replace(/\s+$/, '')}\n\n${block}\n`;
}

const TEMPLATES: Record<ContextFileName, string> = {
  'PROJECT.md': '# Project\n\n## Constraints\n- (Rules every tool must follow in this project. Keep this short.)\n\n## Overview\n(What this project is and how it is laid out.)\n',
  'DECISIONS.md': '# Decisions\n\n(Append-only. Add entries like: ### D-0001 · 2026-01-01 · active)\n',
  'STATE.md': '# State\n\n- Current work:\n- Open questions:\n- Risks:\n',
};

type ProposalRow = {
  id: string;
  file: string;
  base_sha: string | null;
  new_sha: string;
  content: string;
  diff: string;
  source: string;
  task_id: string | null;
  redacted: number;
  state: string;
  note: string | null;
  created_at: number;
  decided_at: number | null;
};

const toProposal = (r: ProposalRow): ContextProposal => ({
  id: r.id,
  file: r.file as ContextFileName,
  baseSha: r.base_sha,
  newSha: r.new_sha,
  content: r.content,
  diff: r.diff,
  source: r.source as ContextProposal['source'],
  redacted: r.redacted === 1,
  state: r.state as ContextProposal['state'],
  createdAt: r.created_at,
  decidedAt: r.decided_at,
  note: r.note,
});

type Disk = { content: string; sha: string } | null;

/** Safe mode opens no writable database: project memory is unavailable, runs get no context, nothing throws at start. */
function unavailableService(): ContextService {
  const off = (): never => {
    throw new AppError('SAFE_MODE', 'Project memory is unavailable while the database is read-only');
  };
  return {
    handoffWrite: off,
    observe: async () => false,
    inboxIngest: off,
    outside: off,
    draftFromReply: off,
    projectionPlan: off,
    projectionApply: off,
    projectionRemove: off,
    status: async () => ({ mode: 'none', projectId: null, message: 'Project memory is unavailable in safe mode.', files: [], pending: 0 }),
    read: off,
    init: off,
    propose: off,
    decide: off,
    restore: off,
    proposals: off,
    history: off,
    disable: off,
    remove: off,
    buildInjection: async (_ws, opts) => ({ text: '', parts: [], dropped: [], flags: [], blocked: null, handoffFrom: null, budget: opts.budget ?? DIGEST_BUDGET }),
  };
}

export function createContextService(deps: Omit<ContextDeps, 'db'> & { db: DatabaseSync | null }): ContextService {
  if (!deps.db) return unavailableService();
  const db = deps.db;
  const { redactor } = deps;
  const now = () => deps.now?.() ?? Date.now();
  const chains = new Map<string, Promise<unknown>>();

  /** One writer per project at a time. */
  const locked = <T>(ws: Workspace, fn: () => Promise<T>): Promise<T> => {
    const key = ws.root.toLowerCase();
    const prev = chains.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    chains.set(key, run.catch(() => undefined));
    return run;
  };

  /** Reads refuse links anywhere on `.orbyte/context/<file>`, the same strict rule writes use. */
  async function assertNoLinks(ws: Workspace, parts: string[]): Promise<boolean> {
    let p = ws.root;
    for (const part of parts) {
      p = join(p, part);
      const st = await lstat(p).catch(() => null);
      if (!st) return false;
      if (st.isSymbolicLink()) throw new AppError('PATH_REJECTED', 'Project memory cannot be read through a link');
    }
    return true;
  }

  async function readDisk(ws: Workspace, path: string): Promise<Disk> {
    if (!(await assertNoLinks(ws, path.split('/')))) return null;
    try {
      const f = await ws.read(path);
      return { content: f.content, sha: f.hash };
    } catch (e) {
      if (e instanceof AppError && e.code === 'NOT_FOUND') return null;
      throw e;
    }
  }

  async function readRoot(ws: Workspace, name: string): Promise<Disk> {
    return readDisk(ws, name);
  }

  async function projectedText(ws: Workspace, pid: string, target: 'agents' | 'claude'): Promise<{ text: string | null; bodySha: string | null; conflict: string | null; mode: ProjectionItem['mode']; before: string }> {
    if (target === 'claude') {
      const d = await readRoot(ws, 'CLAUDE.md');
      const p = planClaudeImport(d?.content ?? null);
      return p.ok ? { text: p.after, bodySha: null, conflict: null, mode: p.mode, before: d?.content ?? '' } : { text: null, bodySha: null, conflict: p.conflict, mode: 'none', before: d?.content ?? '' };
    }
    const d = await readRoot(ws, 'AGENTS.md');
    const inj = await svc.buildInjection(ws, {});
    const last = (db.prepare("SELECT body_sha FROM context_projection WHERE project_id = ? AND target = 'agents'").get(pid) as { body_sha: string } | undefined)?.body_sha ?? null;
    const p = planAgentsBlock(d?.content ?? null, inj.text, last);
    return p.ok ? { text: p.after, bodySha: p.bodySha, conflict: null, mode: p.mode, before: d?.content ?? '' } : { text: null, bodySha: null, conflict: p.conflict, mode: 'none', before: d?.content ?? '' };
  }

  async function planProjection(ws: Workspace, pid: string): Promise<ProjectionPlan> {
    const items: ProjectionItem[] = [];
    for (const target of ['agents', 'claude'] as const) {
      const path = target === 'agents' ? 'AGENTS.md' : 'CLAUDE.md';
      const d = await readRoot(ws, path);
      if (target === 'claude' && !d) continue; // never create CLAUDE.md
      const r = await projectedText(ws, pid, target);
      items.push({ target, path, mode: r.mode, beforeSha: d?.sha ?? null, diff: r.text === null ? '' : lineDiff(r.before, r.text), conflict: r.conflict });
    }
    return { items, verified: PROJECTION_VERIFIED };
  }

  type Loaded = { kind: 'none' } | { kind: 'invalid'; message: string } | { kind: 'ok'; manifest: ContextManifest };
  async function loadManifest(ws: Workspace): Promise<Loaded> {
    let d: Disk;
    try {
      d = await readDisk(ws, MANIFEST);
    } catch (e) {
      return { kind: 'invalid', message: e instanceof Error ? e.message : 'Manifest unreadable' };
    }
    if (!d) return { kind: 'none' };
    try {
      const parsed = ContextManifest.safeParse(JSON.parse(d.content));
      if (!parsed.success) return { kind: 'invalid', message: 'The project memory manifest is not valid. Project memory is off until it is fixed or deleted.' };
      return { kind: 'ok', manifest: parsed.data };
    } catch {
      return { kind: 'invalid', message: 'The project memory manifest is not valid JSON. Project memory is off until it is fixed or deleted.' };
    }
  }

  function projectRow(projectId: string): { enabled: number } | undefined {
    return db.prepare('SELECT enabled FROM context_projects WHERE project_id = ?').get(projectId) as { enabled: number } | undefined;
  }
  function ensureProject(projectId: string, root: string): void {
    const key = sha256(root.toLowerCase()).slice(0, 16);
    if (projectRow(projectId)) db.prepare('UPDATE context_projects SET root_key = ? WHERE project_id = ?').run(key, projectId);
    else db.prepare('INSERT INTO context_projects (project_id, root_key, enabled, created_at) VALUES (?, ?, 1, ?)').run(projectId, key, now());
  }

  const isApproved = (projectId: string, file: string, sha: string) =>
    db.prepare('SELECT 1 FROM context_approved WHERE project_id = ? AND file = ? AND sha256 = ?').get(projectId, file, sha) !== undefined;
  const lastSnapshot = (projectId: string, file: string) =>
    db.prepare('SELECT sha256, content FROM context_snapshots WHERE project_id = ? AND file = ? ORDER BY approved_at DESC, rowid DESC LIMIT 1').get(projectId, file) as { sha256: string; content: string } | undefined;

  function recordApproved(projectId: string, file: string, hash: string, content: string, source: string, taskId: string | null): void {
    const t = now();
    db.prepare('INSERT OR IGNORE INTO context_approved (project_id, file, sha256, approved_at, source, task_id) VALUES (?, ?, ?, ?, ?, ?)').run(projectId, file, hash, t, source, taskId);
    db.prepare('INSERT OR REPLACE INTO context_snapshots (project_id, file, sha256, content, approved_at, source) VALUES (?, ?, ?, ?, ?, ?)').run(projectId, file, hash, content, t, source);
    db.prepare(
      `DELETE FROM context_snapshots WHERE project_id = ? AND file = ? AND rowid NOT IN
       (SELECT rowid FROM context_snapshots WHERE project_id = ? AND file = ? ORDER BY approved_at DESC, rowid DESC LIMIT ?)`,
    ).run(projectId, file, projectId, file, SNAPSHOTS_PER_FILE);
  }

  /** Finishes or discards writes that a crash interrupted. A file is adopted only if it is exactly what the intent described. */
  async function recover(ws: Workspace, projectId: string): Promise<void> {
    const intents = db.prepare('SELECT proposal_id, file, new_sha FROM context_write_intents WHERE project_id = ?').all(projectId) as { proposal_id: string; file: string; new_sha: string }[];
    for (const it of intents) {
      const prop = db.prepare('SELECT content, source, task_id FROM context_proposals WHERE id = ?').get(it.proposal_id) as { content: string; source: string; task_id: string | null } | undefined;
      let adopted = false;
      try {
        const d = await readDisk(ws, rel(it.file));
        if (d && prop && sha256(lf(d.content)) === it.new_sha) {
          recordApproved(projectId, it.file, d.sha, prop.content, prop.source, prop.task_id);
          db.prepare("UPDATE context_proposals SET state = 'applied', decided_at = ?, note = 'Finished after an interrupted write' WHERE id = ?").run(now(), it.proposal_id);
          adopted = true;
        }
      } catch {
        /* unreadable: treated as not adopted */
      }
      if (!adopted) db.prepare("UPDATE context_proposals SET state = 'failed', decided_at = ?, note = 'Write was interrupted; the file was not changed by Orbyte' WHERE id = ? AND state = 'approved'").run(now(), it.proposal_id);
      db.prepare('DELETE FROM context_write_intents WHERE proposal_id = ?').run(it.proposal_id);
    }
  }

  function prune(projectId: string): void {
    db.prepare("DELETE FROM context_proposals WHERE project_id = ? AND state IN ('applied','rejected','expired','failed') AND decided_at IS NOT NULL AND decided_at < ?").run(projectId, now() - PROPOSAL_RETENTION_MS);
  }

  function validateContent(file: ContextFileName, raw: string): { content: string; redacted: boolean } {
    if (raw.includes('\0') || Buffer.from(raw, 'utf8').toString('utf8') !== raw) throw new AppError('BINARY', 'Project memory must be plain UTF-8 text');
    const red = lf(redactor.redact(raw));
    if (Buffer.byteLength(red, 'utf8') > MAX_CONTENT_BYTES) throw new AppError('TOO_LARGE', `Project memory files are limited to ${MAX_CONTENT_BYTES / 1024} KB`);
    void file;
    return { content: red, redacted: red !== lf(raw) };
  }

  async function ready(ws: Workspace): Promise<{ manifest: ContextManifest }> {
    const m = await loadManifest(ws);
    if (m.kind === 'none') throw new AppError('NOT_FOUND', 'Project memory is not set up for this folder');
    if (m.kind === 'invalid') throw new AppError('VALIDATION', m.message);
    ensureProject(m.manifest.projectId, ws.root);
    if (projectRow(m.manifest.projectId)?.enabled !== 1) throw new AppError('VALIDATION', 'Project memory is switched off for this folder');
    return { manifest: m.manifest };
  }

  async function proposeLocked(ws: Workspace, projectId: string, req: { file: ContextFileName; content: string; baseSha: string | null; source: ContextProposalSource; taskId?: string }): Promise<ContextProposal> {
    const { content, redacted } = validateContent(req.file, req.content);
    const disk = await readDisk(ws, rel(req.file));
    if ((disk?.sha ?? null) !== req.baseSha) throw new AppError('CONFLICT', 'The file changed since it was opened. Reload it before proposing a change.');
    if (req.file === 'DECISIONS.md' && disk) {
      const bad = validateDecisionsEdit(disk.content, content);
      if (bad) throw new AppError('VALIDATION', bad);
    }
    if (disk && lf(disk.content) === content) throw new AppError('VALIDATION', 'No change to propose');
    const newSha = sha256(content);
    const id = sha256(`${projectId}|${req.file}|${req.baseSha ?? ''}|${newSha}`).slice(0, 32);
    const existing = db.prepare('SELECT * FROM context_proposals WHERE id = ?').get(id) as ProposalRow | undefined;
    if (existing?.state === 'pending') return toProposal(existing);
    prune(projectId);
    db.prepare(
      `INSERT OR REPLACE INTO context_proposals (id, project_id, file, base_sha, new_sha, content, diff, source, task_id, redacted, state, note, created_at, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)`,
    ).run(id, projectId, req.file, req.baseSha, newSha, content, lineDiff(disk?.content ?? '', content), req.source, req.taskId ?? null, redacted ? 1 : 0, now());
    return toProposal(db.prepare('SELECT * FROM context_proposals WHERE id = ?').get(id) as ProposalRow);
  }

  const get = (id: string, projectId: string): ProposalRow => {
    const r = db.prepare('SELECT * FROM context_proposals WHERE id = ? AND project_id = ?').get(id, projectId) as ProposalRow | undefined;
    if (!r) throw new AppError('NOT_FOUND', 'Proposal not found');
    return r;
  };
  const setState = (id: string, state: string, note: string | null) => db.prepare('UPDATE context_proposals SET state = ?, note = ?, decided_at = ? WHERE id = ?').run(state, note, now(), id);

  async function ensureDirs(ws: Workspace): Promise<void> {
    for (const dir of ['.orbyte', CONTEXT_DIR, `${CONTEXT_DIR}/local`]) {
      const exists = await lstat(join(ws.root, dir)).catch(() => null);
      if (exists?.isSymbolicLink()) throw new AppError('PATH_REJECTED', 'Project memory folders cannot be links');
      if (!exists) await ws.mkdir(dir);
    }
  }

  /** Approves or rejects a proposal. The caller holds the project lock. */
  async function decideLocked(ws: Workspace, pid: string, req: { proposalId: string; decision: 'approve' | 'reject'; editedContent?: string }): Promise<ContextProposal> {
    let row = get(req.proposalId, pid);
    if (row.state !== 'pending') throw new AppError('CONFLICT', `This proposal is already ${row.state}`);
    if (req.decision === 'reject') {
      setState(row.id, 'rejected', null);
      return toProposal(get(row.id, pid));
    }
    const file = row.file as ContextFileName;
    let content = row.content;
    let redacted = row.redacted === 1;
    if (req.editedContent !== undefined) {
      const v = validateContent(file, req.editedContent);
      content = v.content;
      redacted = redacted || v.redacted;
    }
    const disk = await readDisk(ws, rel(file));
    if ((disk?.sha ?? null) !== row.base_sha) {
      setState(row.id, 'expired', 'The file changed after this proposal was made');
      return toProposal(get(row.id, pid));
    }
    if (file === 'DECISIONS.md' && disk) {
      const bad = validateDecisionsEdit(disk.content, content);
      if (bad) throw new AppError('VALIDATION', bad);
    }
    const newSha = sha256(content);
    const diff = req.editedContent !== undefined ? lineDiff(disk?.content ?? '', content) : row.diff;
    db.prepare("UPDATE context_proposals SET state = 'approved', content = ?, new_sha = ?, diff = ?, redacted = ? WHERE id = ?").run(content, newSha, diff, redacted ? 1 : 0, row.id);
    db.prepare('INSERT OR REPLACE INTO context_write_intents (proposal_id, project_id, file, new_sha, created_at) VALUES (?, ?, ?, ?, ?)').run(row.id, pid, file, newSha, now());
    try {
      const w = await ws.write(rel(file), content, row.base_sha);
      recordApproved(pid, file, w.hash, content, row.source, row.task_id);
      db.prepare("UPDATE context_proposals SET state = 'applied', decided_at = ? WHERE id = ?").run(now(), row.id);
      // Any other pending change was based on text that no longer exists.
      db.prepare("UPDATE context_proposals SET state = 'expired', note = 'The file changed after this proposal was made', decided_at = ? WHERE project_id = ? AND file = ? AND state = 'pending'").run(now(), pid, file);
    } catch (e) {
      if (e instanceof AppError && e.code === 'CONFLICT') setState(row.id, 'expired', 'The file changed while saving');
      else setState(row.id, 'failed', e instanceof Error ? e.message.slice(0, 200) : 'Write failed');
      db.prepare('DELETE FROM context_write_intents WHERE proposal_id = ?').run(row.id);
      return toProposal(get(row.id, pid));
    }
    db.prepare('DELETE FROM context_write_intents WHERE proposal_id = ?').run(row.id);
    row = get(row.id, pid);
    return toProposal(row);
  }

  const svc: ContextService = {
    async status(ws) {
      const m = await loadManifest(ws);
      const none = { projectId: null, files: [], pending: 0 };
      if (m.kind === 'none') return { mode: 'none', message: null, ...none };
      if (m.kind === 'invalid') return { mode: 'invalid', message: m.message, ...none };
      const { projectId } = m.manifest;
      ensureProject(projectId, ws.root);
      if (projectRow(projectId)?.enabled !== 1) return { mode: 'disabled', projectId, message: 'Project memory is switched off for this folder.', files: [], pending: 0 };
      await recover(ws, projectId);
      const files: ContextStatus['files'] = [];
      for (const name of CONTEXT_FILES) {
        let d: Disk = null;
        try {
          d = await readDisk(ws, rel(name));
        } catch {
          files.push({ name, state: 'changed-outside', chars: 0, overBudget: false });
          continue;
        }
        const budget = FILE_BUDGETS[name];
        if (!d) files.push({ name, state: 'missing', chars: 0, overBudget: false });
        else files.push({ name, state: isApproved(projectId, name, d.sha) ? 'approved' : 'changed-outside', chars: d.content.length, overBudget: d.content.length > budget });
      }
      const pending = (db.prepare("SELECT COUNT(*) AS n FROM context_proposals WHERE project_id = ? AND state = 'pending'").get(projectId) as { n: number }).n;
      const sourceDrift: string[] = [];
      try {
        const proj = await readDisk(ws, rel('PROJECT.md'));
        const mk = proj ? IMPORT_MARK.exec(proj.content) : null;
        const cur = mk ? await readDisk(ws, mk[1]!) : null;
        if (mk && cur && srcSha(cur.content) !== mk[2]) sourceDrift.push(mk[1]!);
      } catch {
        /* unreadable source: no drift claim */
      }
      return { mode: 'on', projectId, message: null, files, pending, sourceDrift };
    },

    async read(ws, file) {
      const { manifest } = await ready(ws);
      const d = await readDisk(ws, rel(file));
      if (!d) return { name: file, content: '', sha256: null, state: 'missing', approvedContent: null };
      if (isApproved(manifest.projectId, file, d.sha)) return { name: file, content: d.content, sha256: d.sha, state: 'approved', approvedContent: d.content };
      return { name: file, content: d.content, sha256: d.sha, state: 'changed-outside', approvedContent: lastSnapshot(manifest.projectId, file)?.content ?? null };
    },

    init(ws, opts) {
      return locked(ws, async () => {
        const m = await loadManifest(ws);
        if (m.kind === 'invalid') throw new AppError('VALIDATION', m.message);
        await ensureDirs(ws);
        let projectId: string;
        if (m.kind === 'ok') projectId = m.manifest.projectId;
        else {
          projectId = randomUUID();
          const manifest: ContextManifest = { schemaVersion: 1, projectId, files: [...CONTEXT_FILES], budgets: { 'PROJECT.md': FILE_BUDGETS['PROJECT.md'], 'STATE.md': FILE_BUDGETS['STATE.md'], digest: DIGEST_BUDGET } };
          await ws.write(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`, null);
        }
        const gi = await readDisk(ws, `${CONTEXT_DIR}/local/.gitignore`);
        if (!gi) await ws.write(`${CONTEXT_DIR}/local/.gitignore`, '*\n', null);
        ensureProject(projectId, ws.root);
        db.prepare('UPDATE context_projects SET enabled = 1 WHERE project_id = ?').run(projectId);
        await recover(ws, projectId);
        const out: ContextProposal[] = [];
        if (opts?.refreshFromExisting) {
          const proj = await readDisk(ws, rel('PROJECT.md'));
          const src = proj ? IMPORT_MARK.exec(proj.content)?.[1] : undefined;
          const cur = src ? await readDisk(ws, src) : null;
          const next = proj && src && cur ? replaceImported(proj.content, src, cur.content) : null;
          if (proj && next && next !== proj.content) out.push(await proposeLocked(ws, projectId, { file: 'PROJECT.md', content: next, baseSha: proj.sha, source: 'external' }));
          return { projectId, proposals: out };
        }
        for (const name of CONTEXT_FILES) {
          if (await readDisk(ws, rel(name))) continue;
          let text = TEMPLATES[name];
          if (name === 'PROJECT.md' && opts?.seedFromExisting) {
            for (const src of ['AGENTS.md', 'CLAUDE.md']) {
              try {
                const f = await ws.read(src);
                text += `\n${importSection(src, f.content)}`;
                break;
              } catch {
                /* not present or unreadable: skip */
              }
            }
          }
          out.push(await proposeLocked(ws, projectId, { file: name, content: text, baseSha: null, source: 'setup' }));
        }
        return { projectId, proposals: out };
      });
    },

    propose(ws, req) {
      return locked(ws, async () => {
        const { manifest } = await ready(ws);
        return proposeLocked(ws, manifest.projectId, req);
      });
    },

    decide(ws, req) {
      return locked(ws, async () => {
        const { manifest } = await ready(ws);
        return decideLocked(ws, manifest.projectId, req);
      });
    },

    observe(ws, facts, taskId) {
      return locked(ws, async () => {
        const clean = facts.map((f) => f.replace(/\s+/g, ' ').trim().slice(0, OBSERVED_LINE_MAX)).filter(Boolean);
        if (!clean.length) return false;
        let pid: string;
        try {
          pid = (await ready(ws)).manifest.projectId;
        } catch {
          return false; // memory not set up, switched off, or broken: nothing to record
        }
        const disk = await readDisk(ws, rel('STATE.md'));
        if (!disk || !isApproved(pid, 'STATE.md', disk.sha)) return false; // never build on text the user has not approved
        const next = withObserved(lf(disk.content), clean.map((f) => `- ${f}`));
        if (next === lf(disk.content)) return false;
        try {
          const p = await proposeLocked(ws, pid, { file: 'STATE.md', content: next, baseSha: disk.sha, source: 'observed', ...(taskId ? { taskId } : {}) });
          return (await decideLocked(ws, pid, { proposalId: p.id, decision: 'approve' })).state === 'applied';
        } catch {
          return false; // best-effort: a conflict or size limit must never stop a run
        }
      });
    },

    handoffWrite(ws, text) {
      return locked(ws, async () => {
        await ready(ws);
        const path = rel('local/HANDOFF.md');
        const gi = await readDisk(ws, rel('local/.gitignore'));
        if (!gi) await ws.write(rel('local/.gitignore'), '*' + String.fromCharCode(10), null);
        const cur = await readDisk(ws, path);
        await ws.write(path, `${redactor.redact(text).trim()}${String.fromCharCode(10)}`, cur?.sha ?? null);
      });
    },

    inboxIngest(ws) {
      return locked(ws, async () => {
        const { manifest } = await ready(ws);
        const pid = manifest.projectId;
        const inbox = await readDisk(ws, rel('local/INBOX.md'));
        if (!inbox || !inbox.content.trim()) return null;
        const seen = (db.prepare("SELECT body_sha FROM context_projection WHERE project_id = ? AND target = 'inbox'").get(pid) as { body_sha: string } | undefined)?.body_sha;
        if (seen === inbox.sha) return null;
        const state = await readDisk(ws, rel('STATE.md'));
        const prop = await proposeLocked(ws, pid, { file: 'STATE.md', content: withInbox(state?.content ?? '', inbox.content), baseSha: state?.sha ?? null, source: 'external' });
        db.prepare("INSERT OR REPLACE INTO context_projection (project_id, target, body_sha, written_at) VALUES (?, 'inbox', ?, ?)").run(pid, inbox.sha, now());
        return prop;
      });
    },

    async outside(ws) {
      const { manifest } = await ready(ws);
      const row = db.prepare('SELECT MAX(approved_at) AS t FROM context_approved WHERE project_id = ?').get(manifest.projectId) as { t: number | null };
      const since = row?.t ?? null;
      if (since === null) return { changed: 0, since: null, truncated: false };
      const { files, truncated } = await ws.files();
      let changed = 0;
      for (const f of files.slice(0, 3000)) {
        if (f.startsWith('.orbyte/')) continue;
        const st = await lstat(join(ws.root, f)).catch(() => null);
        if (st && st.isFile() && st.mtimeMs > since + 2000) changed++;
      }
      return { changed, since, truncated: truncated || files.length > 3000 };
    },

    draftFromReply(ws, reply) {
      return locked(ws, async () => {
        const { manifest } = await ready(ws);
        const draft = extractDraft(reply);
        if (!draft) throw new AppError('VALIDATION', 'The reply had no fenced markdown block to use as a draft');
        const state = await readDisk(ws, rel('STATE.md'));
        return proposeLocked(ws, manifest.projectId, { file: 'STATE.md', content: carryObserved(draft, lf(state?.content ?? '')), baseSha: state?.sha ?? null, source: 'model' });
      });
    },

    async projectionPlan(ws) {
      const { manifest } = await ready(ws);
      return planProjection(ws, manifest.projectId);
    },

    projectionApply(ws, req) {
      return locked(ws, async () => {
        const { manifest } = await ready(ws);
        const pid = manifest.projectId;
        const plan = await planProjection(ws, pid);
        const item = plan.items.find((i) => i.target === req.target);
        if (!item) throw new AppError('VALIDATION', 'Nothing to project for that target');
        if (item.conflict) throw new AppError('CONFLICT', item.conflict);
        if (item.beforeSha !== req.beforeSha) throw new AppError('CONFLICT', 'The file changed after you reviewed the diff. Review it again.');
        if (item.mode === 'noop' || item.mode === 'none') return item;
        const after = await projectedText(ws, pid, req.target);
        await ws.write(item.path, after.text!, item.beforeSha);
        if (req.target === 'agents' && after.bodySha) db.prepare('INSERT OR REPLACE INTO context_projection (project_id, target, body_sha, written_at) VALUES (?, ?, ?, ?)').run(pid, 'agents', after.bodySha, now());
        return { ...item, mode: 'noop', beforeSha: null, diff: '' };
      });
    },

    projectionRemove(ws) {
      return locked(ws, async () => {
        const { manifest } = await ready(ws);
        const pid = manifest.projectId;
        const d = await readRoot(ws, 'AGENTS.md');
        if (!d) throw new AppError('NOT_FOUND', 'AGENTS.md does not exist');
        const last = (db.prepare("SELECT body_sha FROM context_projection WHERE project_id = ? AND target = 'agents'").get(pid) as { body_sha: string } | undefined)?.body_sha ?? null;
        const plan = removeAgentsBlock(d.content, last);
        if (!plan.ok) throw new AppError('CONFLICT', plan.conflict);
        await ws.write('AGENTS.md', plan.after, d.sha);
        db.prepare("DELETE FROM context_projection WHERE project_id = ? AND target = 'agents'").run(pid);
        return { target: 'agents', path: 'AGENTS.md', mode: 'replace', beforeSha: null, diff: '', conflict: null };
      });
    },

    restore(ws, req) {
      return locked(ws, async () => {
        const { manifest } = await ready(ws);
        const snap = db.prepare('SELECT content FROM context_snapshots WHERE project_id = ? AND file = ? AND sha256 = ?').get(manifest.projectId, req.file, req.sha256) as { content: string } | undefined;
        if (!snap) throw new AppError('NOT_FOUND', 'That version is no longer kept');
        const disk = await readDisk(ws, rel(req.file));
        return proposeLocked(ws, manifest.projectId, { file: req.file, content: snap.content, baseSha: disk?.sha ?? null, source: 'restore' });
      });
    },

    async proposals(ws) {
      const { manifest } = await ready(ws);
      const rows = db.prepare('SELECT * FROM context_proposals WHERE project_id = ? ORDER BY created_at DESC LIMIT 100').all(manifest.projectId) as ProposalRow[];
      return rows.map(toProposal);
    },

    async history(ws, file) {
      const { manifest } = await ready(ws);
      const d = await readDisk(ws, rel(file)).catch(() => null);
      const rows = db.prepare('SELECT sha256, approved_at, source FROM context_snapshots WHERE project_id = ? AND file = ? ORDER BY approved_at DESC, rowid DESC').all(manifest.projectId, file) as { sha256: string; approved_at: number; source: string }[];
      return rows.map((r) => ({ sha256: r.sha256, approvedAt: r.approved_at, source: r.source, current: d?.sha === r.sha256 }));
    },

    disable(ws) {
      return locked(ws, async () => {
        const m = await loadManifest(ws);
        if (m.kind !== 'ok') throw new AppError('NOT_FOUND', 'Project memory is not set up for this folder');
        ensureProject(m.manifest.projectId, ws.root);
        db.prepare('UPDATE context_projects SET enabled = 0 WHERE project_id = ?').run(m.manifest.projectId);
      });
    },

    remove(ws) {
      return locked(ws, async () => {
        const m = await loadManifest(ws);
        if (m.kind === 'none') return;
        // Files go to the OS trash first; Orbyte's records are dropped only after that succeeded.
        await ws.remove(CONTEXT_DIR);
        if (m.kind === 'ok') {
          const pid = m.manifest.projectId;
          for (const t of ['context_approved', 'context_snapshots', 'context_proposals', 'context_write_intents', 'context_projects']) db.prepare(`DELETE FROM ${t} WHERE project_id = ?`).run(pid);
        }
      });
    },

    async buildInjection(ws, opts) {
      const budget = opts.budget ?? DIGEST_BUDGET;
      const none = (flag: string | null): ContextInjection => ({ text: '', parts: [], dropped: [], flags: flag ? [flag] : [], blocked: null, handoffFrom: null, budget });
      const m = await loadManifest(ws);
      if (m.kind === 'none') return none(null);
      if (m.kind === 'invalid') return none('project memory is off: invalid manifest');
      const pid = m.manifest.projectId;
      ensureProject(pid, ws.root);
      if (projectRow(pid)?.enabled !== 1) return none(null);
      await recover(ws, pid);
      const flags: string[] = [];
      const pick = async (name: ContextFileName) => {
        let d: Disk = null;
        try {
          d = await readDisk(ws, rel(name));
        } catch {
          flags.push(`${name} unreadable: using the last approved version`);
        }
        if (d && isApproved(pid, name, d.sha)) return { text: d.content, sha256: d.sha };
        const snap = lastSnapshot(pid, name);
        if (d) flags.push(`${name} changed outside Orbyte${snap ? ': using the last approved version' : ': not used until you accept it'}`);
        return snap ? { text: snap.content, sha256: snap.sha256 } : null;
      };
      const project = await pick('PROJECT.md');
      const state = await pick('STATE.md');
      const decisions = await pick('DECISIONS.md');
      return buildDigest({ project, state, decisions, handoff: opts.handoff ?? null, flags, budget });
    },
  };
  return svc;
}
