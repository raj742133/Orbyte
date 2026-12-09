// Line ranges of the change blocks of an engine diff, numbered exactly like shared/diff-blocks (so a checkbox index is
// the index approvals:decide `keep` and the patch engine's narrow() use). Pure; shared by the renderer and tests.
import { diffBlocks } from './diff-blocks';

export interface BlockRange {
  index: number;
  /** 1-based lines on the proposed (new) side; end < start when the block only removes lines (then start is the line after). */
  newStart: number;
  newEnd: number;
  oldStart: number;
  oldEnd: number;
  added: number;
  removed: number;
}

/** Line ranges of each change block of an engine diff (headers ignored). Pure, unit tested. */
export function blockRanges(diff: string): BlockRange[] {
  const out: BlockRange[] = [];
  let oldLine = 0;
  let newLine = 0;
  for (const { line, block } of diffBlocks(diff)) {
    if (block < 0) {
      oldLine++;
      newLine++;
      continue;
    }
    const r = (out[block] ??= { index: block, newStart: newLine + 1, newEnd: newLine, oldStart: oldLine + 1, oldEnd: oldLine, added: 0, removed: 0 });
    if (line.startsWith('+')) {
      newLine++;
      r.added++;
      r.newEnd = newLine;
    } else {
      oldLine++;
      r.removed++;
      r.oldEnd = oldLine;
    }
  }
  return out;
}

/** Human label for a block: where it lands in the proposed file. */
export function blockLabel(b: BlockRange): string {
  if (b.added === 0) return `Removes ${b.removed} line${b.removed === 1 ? '' : 's'} before L${b.newStart}`;
  return b.newStart === b.newEnd ? `L${b.newStart}` : `L${b.newStart}–${b.newEnd}`;
}
