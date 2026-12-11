// Per-change undo for the editor's diff panel: split a unified diff into hunks and put one hunk's old lines back into the
// working file. Pure, so it is unit tested. It refuses when the file no longer matches what the hunk says it holds.
export interface Hunk {
  text: string;
  newStart: number;
  oldLines: string[];
  newLines: string[];
  /** Git's "No newline at end of file" marker on the old or the new side. */
  oldNoEol?: boolean;
  newNoEol?: boolean;
}

export function parseHunks(diff: string): { head: string; hunks: Hunk[] } {
  const lines = diff.split('\n');
  const head: string[] = [];
  const hunks: Hunk[] = [];
  let cur: (Hunk & { body: string[] }) | null = null;
  let last = ' ';
  for (const line of lines) {
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (m) {
      if (cur) hunks.push(done(cur));
      cur = { text: '', newStart: Number(m[1]), oldLines: [], newLines: [], body: [line] };
      continue;
    }
    if (!cur) {
      head.push(line);
      continue;
    }
    cur.body.push(line);
    if (line.startsWith('\\')) {
      // "\ No newline at end of file" applies to the line just before it.
      if (last !== '+') cur.oldNoEol = true;
      if (last !== '-') cur.newNoEol = true;
      continue;
    }
    last = line[0] ?? ' ';
    const t = line.slice(1).replace(/\r$/, '');
    if (line.startsWith('-')) cur.oldLines.push(t);
    else if (line.startsWith('+')) cur.newLines.push(t);
    else if (line.startsWith(' ') || line === '') {
      cur.oldLines.push(t);
      cur.newLines.push(t);
    }
  }
  if (cur) hunks.push(done(cur));
  return { head: head.join('\n'), hunks };
}

function done(h: Hunk & { body: string[] }): Hunk {
  while (h.body.length > 1 && h.body[h.body.length - 1] === '') {
    h.body.pop();
    h.oldLines.pop();
    h.newLines.pop();
  }
  return { text: h.body.join('\n'), newStart: h.newStart, oldLines: h.oldLines, newLines: h.newLines, ...(h.oldNoEol ? { oldNoEol: true } : {}), ...(h.newNoEol ? { newNoEol: true } : {}) };
}

/** The file text with this hunk undone, or null when the file no longer matches the hunk. Keeps CRLF files CRLF. */
export function revertHunk(content: string, h: Hunk): string | null {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.split('\n').map((l) => l.replace(/\r$/, ''));
  const at = h.newLines.length === 0 ? h.newStart : h.newStart - 1; // a pure deletion's +N,0 points at the line before
  for (let i = 0; i < h.newLines.length; i++) if (lines[at + i] !== h.newLines[i]) return null;
  lines.splice(at, h.newLines.length, ...h.oldLines);
  // At the end of the file, put the final newline back (or take it away) to match the old side.
  if (h.newNoEol && !h.oldNoEol && at + h.oldLines.length === lines.length) lines.push('');
  if (h.oldNoEol && !h.newNoEol && lines[lines.length - 1] === '' && at + h.oldLines.length === lines.length - 1) lines.pop();
  return lines.join(eol);
}

/** Gutter marks for the editor from an unstaged diff: new-file line numbers that were added, changed, or sit after a deletion. */
export function gutterMarks(diff: string): { added: number[]; modified: number[]; deleted: number[] } {
  const out = { added: [] as number[], modified: [] as number[], deleted: [] as number[] };
  let line = 0;
  let inHunk = false;
  let dels = 0;
  let adds: number[] = [];
  const flush = () => {
    if (adds.length) (dels > 0 ? out.modified : out.added).push(...adds);
    else if (dels > 0) out.deleted.push(Math.max(1, line - 1));
    dels = 0;
    adds = [];
  };
  for (const raw of diff.split('\n')) {
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (m) {
      flush();
      line = Number(m[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk || raw.startsWith('\\')) continue;
    if (raw.startsWith('-')) {
      if (adds.length) flush();
      dels++;
    } else if (raw.startsWith('+')) adds.push(line++);
    else {
      flush();
      line++;
    }
  }
  flush();
  return out;
}
