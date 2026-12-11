// Orbyte's board, to-do and highlight tools reach the agent through the loopback MCP server, which only the Claude Code
// adapter can attach per run (--mcp-config). Antigravity print mode (agy 1.5.26) has no per-run MCP flag: its MCP servers
// come only from the global ~/.gemini/config/mcp_config.json or a plugin (persistent files that would hold the server's
// bearer token), or from `agy acp` sessions. So on Antigravity these requests are answered with a patch, and the user is
// told why. Pure, no I/O; the prompt is untrusted and only selects fixed strings.
import { DIAGRAM_REQUEST, EXCALIDRAW_HINT } from './diagram-hint';
import { CODE_LOCATE_REQUEST, OPEN_MARKER_HINT } from './open-file';
import { POINT_MARKER_HINT, UI_LOCATE_REQUEST } from './point-at';

export const TODO_REQUEST = /\b(to-?dos?|todo ?list|to-do ?list)\b/i;
export const BOARD_REQUEST = /\b(board|whiteboard|excalidraw|draw(?:ing)?|diagram|flow ?chart)\b/i;
export const HIGHLIGHT_REQUEST = /\bhighlight\b/i;

/**
 * True when the request would use one of Orbyte's board or to-do MCP tools on Claude Code (Antigravity then gets the
 * "use Claude Code" note). Highlight and code-location requests are not here: on Antigravity they work through the
 * `[[open:...]]` marker (open-file.ts), so there is nothing to apologise for.
 */
export function needsOrbyteTools(prompt: string): boolean {
  // "Where is the board?" is a question about Orbyte's window (answered with a [[point:]] marker), not a board edit.
  if (UI_LOCATE_REQUEST.test(prompt)) return false;
  return TODO_REQUEST.test(prompt) || BOARD_REQUEST.test(prompt);
}

const TODO_LINES =
  'The user\'s to-do list is the file TODO.md in the project root (the To-dos panel shows it): one "- [ ] item" line per open to-do, "- [x] item" when done. To add, tick or change a to-do, propose a patch to TODO.md (create it with an empty "search" if it does not exist).';
const BOARD_LINES = 'The board is the Draw tab: it shows the .excalidraw files in the drawings/ folder. To draw on it, propose a patch that creates or changes drawings/<name>.excalidraw.';

/** Extra instructions for Antigravity: do the to-do or board change as a patch (same files the panels read). */
export function antigravityToolLines(prompt: string): string {
  const out: string[] = [];
  const uiQuestion = UI_LOCATE_REQUEST.test(prompt);
  if (TODO_REQUEST.test(prompt) && !uiQuestion) out.push(TODO_LINES);
  if (BOARD_REQUEST.test(prompt) && !uiQuestion) {
    out.push(BOARD_LINES);
    // Diagram words already bring the Excalidraw file format through the skill context; plain board requests do not.
    if (!DIAGRAM_REQUEST.test(prompt)) out.push(EXCALIDRAW_HINT);
  }
  if (CODE_LOCATE_REQUEST.test(prompt)) out.push(OPEN_MARKER_HINT);
  if (UI_LOCATE_REQUEST.test(prompt)) out.push(POINT_MARKER_HINT);
  return out.length ? `\n${out.join('\n')}` : '';
}

export const ANTIGRAVITY_TOOL_NOTE = 'Note: Board and to-do tools work with Claude Code. On Antigravity this comes as a change for you to approve; switch this chat to Claude Code to let the agent use them directly.';
