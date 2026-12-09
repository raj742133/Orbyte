// Renderer-side shape check for `editor:highlight` (main already validated it with the zod EditorHighlightEvent schema;
// this keeps zod out of the renderer bundle). Anything unexpected is dropped, never drawn.
import type { EditorHighlightEvent } from '../../shared/schemas/editor';

const int = (v: unknown, max = 1_000_000) => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= max;
const relPath = (p: unknown) => typeof p === 'string' && p.length > 0 && p.length <= 1024 && !/^([A-Za-z]:|[\\/])/.test(p) && !p.split(/[\\/]/).includes('..');

export function isHighlightEvent(v: unknown): v is EditorHighlightEvent {
  if (!v || typeof v !== 'object') return false;
  const e = v as Record<string, unknown>;
  if (typeof e['projectId'] !== 'string' || typeof e['clear'] !== 'boolean' || !Array.isArray(e['ranges']) || e['ranges'].length > 20) return false;
  if (e['path'] !== undefined && !relPath(e['path'])) return false;
  if (e['open'] !== undefined && typeof e['open'] !== 'boolean') return false;
  return e['ranges'].every((r: unknown) => {
    if (!r || typeof r !== 'object') return false;
    const x = r as Record<string, unknown>;
    return int(x['startLine']) && int(x['endLine']) && (x['endLine'] as number) >= (x['startLine'] as number) && (x['label'] === undefined || (typeof x['label'] === 'string' && x['label'].length <= 120));
  });
}
