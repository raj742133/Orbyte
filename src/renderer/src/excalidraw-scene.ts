// Pure helpers for `.excalidraw` files, kept apart from the (large, lazily loaded) Excalidraw component so they are cheap to import and test.
// A scene file is untrusted text: it is only ever parsed as JSON data and then normalised by Excalidraw's own `restore`.

export const EXCALIDRAW_EXT = '.excalidraw';
export const isExcalidrawPath = (path: string | undefined | null): boolean => !!path && path.toLowerCase().endsWith(EXCALIDRAW_EXT);

export interface ParsedScene {
  elements: unknown[];
  appState: Record<string, unknown>;
  files: Record<string, unknown>;
}
export type SceneParse = { ok: true; scene: ParsedScene } | { ok: false; reason: string };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** An empty file is a blank board. Anything else must be a JSON object with an `elements` array. */
export function parseScene(text: string): SceneParse {
  if (text.trim() === '') return { ok: true, scene: { elements: [], appState: {}, files: {} } };
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'This file is not valid JSON.' };
  }
  if (!isObject(data) || !Array.isArray(data.elements)) return { ok: false, reason: 'This file is not an Excalidraw scene (no "elements" list).' };
  if (data.type !== undefined && data.type !== 'excalidraw') return { ok: false, reason: `Unexpected file type "${String(data.type)}".` };
  return {
    ok: true,
    scene: { elements: data.elements, appState: isObject(data.appState) ? data.appState : {}, files: isObject(data.files) ? data.files : {} },
  };
}

/** Bytes that are written by an agent or by hand-made tools: a minimal valid scene, ready for Excalidraw to open. */
export const BLANK_SCENE = JSON.stringify({ type: 'excalidraw', version: 2, source: 'orbyte', elements: [], appState: { viewBackgroundColor: '#ffffff' }, files: {} }, null, 2);
