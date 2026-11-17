// OUC-2: pure planning for the managed block in the user's root AGENTS.md and the @AGENTS.md line in CLAUDE.md.
// Nothing here touches disk. The caller shows the diff, and writes only after the user approves it.
// Rule: text outside our markers is never changed (byte-identical). Anything ambiguous is a conflict, never a guess.
import { createHash } from 'node:crypto';

export const BLOCK_BEGIN = '<!-- orbyte:context:begin v1 -->';
export const BLOCK_END = '<!-- orbyte:context:end -->';
export const BLOCK_MAX_CHARS = 8000;
export const CLAUDE_IMPORT_LINE = '@AGENTS.md';

const lf = (s: string) => s.replace(/\r\n/g, '\n');
export const blockSha = (body: string) => createHash('sha256').update(lf(body).trim()).digest('hex');

export type BlockPlan =
  | { ok: true; mode: 'create' | 'append' | 'replace' | 'noop'; after: string; bodySha: string }
  | { ok: false; conflict: string };

interface Marker {
  kind: 'begin' | 'end';
  start: number; // offset of the line start
  end: number; // offset just after the line's text (before its line break)
}

/** Marker lines outside fenced code. Marker-looking text inside a fence is ordinary text. */
function scan(text: string): { markers: Marker[]; stray: boolean } {
  const markers: Marker[] = [];
  let stray = false;
  let fence: string | null = null;
  let pos = 0;
  for (const line of text.split('\n')) {
    const raw = line.endsWith('\r') ? line.slice(0, -1) : line;
    const t = raw.trim();
    const f = /^(`{3,}|~{3,})/.exec(t);
    if (f) {
      if (fence === null) fence = f[1]![0]!;
      else if (f[1]![0] === fence) fence = null;
    } else if (fence === null) {
      if (t === BLOCK_BEGIN) markers.push({ kind: 'begin', start: pos, end: pos + raw.length });
      else if (t === BLOCK_END) markers.push({ kind: 'end', start: pos, end: pos + raw.length });
      else if (t.includes('orbyte:context:')) stray = true;
    }
    pos += line.length + 1;
  }
  return { markers, stray };
}

/** What to write into AGENTS.md so it holds exactly one block with `body`. `lastBodySha` is the hash Orbyte last wrote. */
export function planAgentsBlock(existing: string | null, body: string, lastBodySha: string | null): BlockPlan {
  const text = body.trim();
  if (!text) return { ok: false, conflict: 'There is no approved project memory to project yet.' };
  if (text.length > BLOCK_MAX_CHARS) return { ok: false, conflict: `The block would be ${text.length} characters; the limit is ${BLOCK_MAX_CHARS}. Shorten the approved memory first.` };
  const bodySha = blockSha(text);
  if (existing === null) return { ok: true, mode: 'create', after: `${BLOCK_BEGIN}\n${text}\n${BLOCK_END}\n`, bodySha };
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const block = [BLOCK_BEGIN, ...text.split('\n'), BLOCK_END].join(eol);
  const { markers, stray } = scan(existing);
  if (markers.length === 0) {
    if (stray) return { ok: false, conflict: 'AGENTS.md contains an Orbyte marker that is not a complete, exact marker line. Fix it by hand, then try again.' };
    const sep = existing === '' ? '' : existing.endsWith('\n') ? eol : `${eol}${eol}`;
    return { ok: true, mode: 'append', after: `${existing}${sep}${block}${eol}`, bodySha };
  }
  if (markers.length !== 2 || markers[0]!.kind !== 'begin' || markers[1]!.kind !== 'end' || stray) {
    return { ok: false, conflict: 'AGENTS.md has duplicated, nested or unbalanced Orbyte markers. Nothing was changed. Fix it by hand, then try again.' };
  }
  const [b, e] = markers as [Marker, Marker];
  const inner = existing.slice(b.end, e.start);
  const innerText = lf(inner).trim();
  if (lastBodySha === null || blockSha(innerText) !== lastBodySha) {
    return { ok: false, conflict: 'The block in AGENTS.md was edited after Orbyte wrote it (or was not written by this project). Keep your version, or remove the markers and try again. Nothing was changed.' };
  }
  const after = `${existing.slice(0, b.start)}${block}${existing.slice(e.end)}`;
  return { ok: true, mode: after === existing ? 'noop' : 'replace', after, bodySha };
}

export type ImportPlan = { ok: true; mode: 'none' | 'noop' | 'append'; after: string | null } | { ok: false; conflict: string };

/** Claude Code reads AGENTS.md natively only in newer versions; an existing CLAUDE.md gets one import line. */
export function planClaudeImport(existing: string | null): ImportPlan {
  if (existing === null) return { ok: true, mode: 'none', after: null };
  const present = lf(existing)
    .split('\n')
    .some((l) => l.trim() === CLAUDE_IMPORT_LINE);
  if (present) return { ok: true, mode: 'noop', after: existing };
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const sep = existing === '' ? '' : existing.endsWith('\n') ? '' : eol;
  return { ok: true, mode: 'append', after: `${existing}${sep}${CLAUDE_IMPORT_LINE}${eol}` };
}

/** Removes our block (and only it). Used by "Remove projection". */
export function removeAgentsBlock(existing: string, lastBodySha: string | null): BlockPlan {
  const { markers, stray } = scan(existing);
  if (markers.length !== 2 || markers[0]!.kind !== 'begin' || markers[1]!.kind !== 'end' || stray) return { ok: false, conflict: 'No single intact Orbyte block was found.' };
  const [b, e] = markers as [Marker, Marker];
  if (lastBodySha === null || blockSha(existing.slice(b.end, e.start)) !== lastBodySha) return { ok: false, conflict: 'The block was edited after Orbyte wrote it; remove it by hand.' };
  let end = e.end;
  if (existing.startsWith('\r\n', end)) end += 2;
  else if (existing[end] === '\n') end += 1;
  let head = existing.slice(0, b.start);
  // Append added one blank separator line; take it back when the block was last in the file.
  if (end >= existing.length) {
    if (head.endsWith('\r\n\r\n')) head = head.slice(0, -2);
    else if (head.endsWith('\n\n')) head = head.slice(0, -1);
  }
  return { ok: true, mode: 'replace', after: `${head}${existing.slice(end)}`, bodySha: lastBodySha };
}
