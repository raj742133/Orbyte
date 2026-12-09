// open_file: the agent shows the user where code is. Claude Code calls it as an MCP tool (preview-mcp.ts); Antigravity has
// no per-run MCP, so it writes a `[[open:path#Lstart-end]]` marker line in its reply, which main strips and turns into the
// same call. Either way the path and lines come from the model (untrusted): RelPath refuses absolute and `..` paths, and
// the read goes through the workspace policy (inside the folder, text, size-capped) before anything reaches the renderer.
// Read-only: nothing is written to disk.
import { OpenFileArgs, type EditorHighlightEvent } from '../../shared/schemas/editor';

export interface OpenFiles {
  id: string;
  read(rel: string): Promise<{ content: string }>;
}

/** Validates the request against the real file, then emits one editor:highlight event (open-only when no lines). */
export async function openFileForAgent(ws: OpenFiles, args: unknown, emit: (e: EditorHighlightEvent) => void): Promise<{ ok: boolean; text: string }> {
  const a = OpenFileArgs.safeParse(args);
  if (!a.success) return { ok: false, text: `Invalid arguments: ${a.error.issues[0]?.message ?? ''}` };
  const path = a.data.path.replace(/\\/g, '/');
  let lines: number;
  try {
    lines = (await ws.read(path)).content.split(/\r?\n/).length;
  } catch (e) {
    return { ok: false, text: `Cannot open ${path}: ${e instanceof Error ? e.message.slice(0, 200) : 'not readable'}` };
  }
  const { startLine, endLine, label } = a.data;
  if (startLine === undefined) {
    emit({ projectId: ws.id, path, ranges: [], clear: false, open: true, at: Date.now() });
    return { ok: true, text: `Opened ${path} in the editor for the user.` };
  }
  if (startLine > lines) return { ok: false, text: `${path} has ${lines} lines; line ${startLine} is past the end.` };
  const end = Math.min(endLine ?? startLine, lines);
  emit({ projectId: ws.id, path, ranges: [{ startLine, endLine: end, ...(label ? { label } : {}) }], clear: false, at: Date.now() });
  return { ok: true, text: `Opened ${path} at lines ${startLine}-${end} (highlighted) for the user.` };
}

/** At most this many markers in one reply are acted on; the rest are only stripped. */
export const MAX_OPEN_MARKERS = 3;
const MARKER = /\[\[open:([^\]\s#]{1,1024})(?:#L(\d{1,7})(?:-L?(\d{1,7}))?)?\]\]/g;

/**
 * Takes `[[open:path#L10-20]]` markers out of a reply. Returns the reply without them (a line holding only markers is
 * dropped) and the parsed requests, still unvalidated: pass each to openFileForAgent.
 */
export function extractOpenMarkers(message: string): { message: string; refs: Array<{ path: string; startLine?: number; endLine?: number }> } {
  const refs: Array<{ path: string; startLine?: number; endLine?: number }> = [];
  if (!message.includes('[[open:')) return { message, refs };
  const kept: string[] = [];
  for (const line of message.split('\n')) {
    const stripped = line.replace(MARKER, (_m, path: string, s?: string, e?: string) => {
      if (refs.length < MAX_OPEN_MARKERS) refs.push({ path, ...(s ? { startLine: Number(s) } : {}), ...(s && e ? { endLine: Number(e) } : {}) });
      return '';
    });
    if (stripped === line) kept.push(line);
    else if (stripped.trim() !== '') kept.push(stripped.replace(/[ \t]+$/, '')); // a line that held only markers is dropped
  }
  return { message: kept.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd(), refs };
}

/** Code-location questions ("where is the toolbar code", "show me the function that...", "which file"). */
export const CODE_LOCATE_REQUEST = /\b(where(?:'s| is| are| does| do)?\b.{0,60}\b(code|defined|implemented|declared|handled|rendered|function|component|class|file|logic)|which file|show me (?:the )?(code|function|file|component|class)|open (?:the )?file|point (?:me )?(?:to|at)|highlight)\b/i;

/** The Antigravity instruction for the marker (Claude Code gets the open_file tool instead). */
export const OPEN_MARKER_HINT =
  'When your answer points at specific code in this project (where something is, or what you changed), add one line per place, at most 3, in your message: [[open:relative/path#L<start>-<end>]] (for example [[open:src/app.ts#L10-24]]). Orbyte removes these lines and opens the file in its Code tab with those lines highlighted. Use real project-relative paths and line numbers you have read; never absolute paths or "..".';
