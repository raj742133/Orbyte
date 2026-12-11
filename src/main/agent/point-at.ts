// point_at for Antigravity: agy print mode has no per-run MCP (see tool-hint.ts), so for questions about where something
// is in Orbyte it is asked to write a `[[point:target-id]]` (or `[[point:target-id|short label]]`) line, which main strips
// from the reply and turns into the same `ui:point` event the point_at MCP tool sends. The id and label are model output
// (untrusted): only ids from the fixed registry pass PointArgs, and the label is plain text, capped.
import { POINT_TARGET_IDS, PointArgs } from '../../shared/schemas/point';

/** At most this many markers in one reply are acted on (the pointer shows one at a time); the rest are only stripped. */
export const MAX_POINT_MARKERS = 1;
const MARKER = /\[\[point:([a-z0-9-]{1,40})(?:\|([^\]\n]{0,120}))?\]\]/g;

/**
 * Takes `[[point:id|label]]` markers out of a reply. Returns the reply without them (a line holding only markers is
 * dropped) and the requests that passed validation (unknown ids are dropped silently).
 */
export function extractPointMarkers(message: string): { message: string; points: PointArgs[] } {
  const points: PointArgs[] = [];
  if (!message.includes('[[point:')) return { message, points };
  const kept: string[] = [];
  for (const line of message.split('\n')) {
    const stripped = line.replace(MARKER, (_m, target: string, label?: string) => {
      const v = PointArgs.safeParse({ target, ...(label && label.trim() ? { label: label.trim().slice(0, 80) } : {}) });
      if (v.success && points.length < MAX_POINT_MARKERS) points.push(v.data);
      return '';
    });
    if (stripped === line) kept.push(line);
    else if (stripped.trim() !== '') kept.push(stripped.replace(/[ \t]+$/, ''));
  }
  return { message: kept.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd(), points };
}

/** Questions about where something is in Orbyte itself ("where is the board", "which button opens settings", "point at the Board button"). */
export const UI_LOCATE_REQUEST =
  /\b(?:where(?:'s| is| are| do i find| can i find)\s+(?:the\s+|my\s+)?(?:board|browser|notes|to-?dos?|terminal|settings|skills|missions|help|sidebar|status ?line|changes tab|source control|git tab|layout switch|composer|menu)s?\b|point (?:at|to)\s+(?:the\s+|my\s+)?(?:board|browser|notes|to-?dos?|terminal|settings|skills|missions|help|sidebar|status ?line|changes tab|source control|git tab|layout switch|composer|menu)s?\b|which (?:button|tab|panel|pane)\b|how do i (?:open|find|get to) (?:the\s+|my\s+)?(?:board|browser|notes|to-?dos?|terminal|settings|skills|missions|help|sidebar|status ?line|source control)\b|in orbyte\b.{0,40}\bwhere\b)/i;

/** The Antigravity instruction for the marker (Claude Code gets the point_at tool instead). */
export const POINT_MARKER_HINT = `When your answer tells the user where something is in Orbyte's own window, add one line: [[point:<id>]] or [[point:<id>|short label]], with <id> one of: ${POINT_TARGET_IDS.join(', ')}. Orbyte removes the line and draws a ring around that part of its window for a few seconds.`;
