// Pure helpers for the Draw tab: which folder holds the drawings and what the next new drawing is called.
import { isExcalidrawPath } from './excalidraw-scene';

export const DRAW_DIR = 'drawings';

/** `drawings/<name>` for a file name, so every drawing the tab creates stays in one folder of the project. */
export const drawPath = (name: string): string => `${DRAW_DIR}/${name}`;

/** Only `.excalidraw` files directly inside the drawings folder, sorted by name. */
export function drawingNames(entries: readonly { name: string; kind: string }[]): string[] {
  return entries
    .filter((e) => e.kind === 'file' && isExcalidrawPath(e.name))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

/** `drawing-1.excalidraw`, `drawing-2.excalidraw`, … the first one that is not taken. */
export function nextDrawingName(taken: readonly string[]): string {
  const set = new Set(taken.map((n) => n.toLowerCase()));
  for (let i = 1; ; i++) {
    const n = `drawing-${i}.excalidraw`;
    if (!set.has(n)) return n;
  }
}
