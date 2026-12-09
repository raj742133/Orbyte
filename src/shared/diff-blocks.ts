// Change blocks of a proposed edit: each run of consecutive -/+ lines in the engine's full-file diff is one block the
// user can accept or skip. Shared so the approval card and the patch engine number blocks the same way.
const isChange = (l: string) => (l.startsWith('-') && !l.startsWith('--- ')) || (l.startsWith('+') && !l.startsWith('+++ '));

/** Body lines of the diff (headers dropped), each tagged with its block index (-1 for unchanged lines). */
export function diffBlocks(diff: string): { line: string; block: number }[] {
  const out: { line: string; block: number }[] = [];
  let block = -1;
  let inRun = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('--- ') || line.startsWith('+++ ')) continue;
    if (isChange(line)) {
      if (!inRun) block++;
      inRun = true;
      out.push({ line, block });
    } else {
      inRun = false;
      out.push({ line, block: -1 });
    }
  }
  return out;
}

export const countBlocks = (diff: string): number => diffBlocks(diff).reduce((n, x) => Math.max(n, x.block + 1), 0);

/** The file text with only the kept blocks applied (skipped blocks keep their old lines). Lines are joined with `eol`. */
export function applyBlocks(diff: string, keep: ReadonlySet<number>, eol = '\n'): string {
  const lines: string[] = [];
  for (const { line, block } of diffBlocks(diff)) {
    const body = line.slice(1);
    if (block < 0) lines.push(body);
    else if (line.startsWith('+') ? keep.has(block) : !keep.has(block)) lines.push(body);
  }
  return lines.join(eol);
}
