// Pure helpers for the Draw tab: which files count as drawings and what a new drawing is called.
import { describe, expect, it } from 'vitest';
import { DRAW_DIR, drawPath, drawingNames, nextDrawingName } from '../../src/renderer/src/draw';

describe('drawingNames', () => {
  it('keeps only .excalidraw files, sorted naturally', () => {
    const entries = [
      { name: 'drawing-10.excalidraw', kind: 'file' },
      { name: 'drawing-2.excalidraw', kind: 'file' },
      { name: 'notes.txt', kind: 'file' },
      { name: 'sub.excalidraw', kind: 'dir' },
      { name: 'link.excalidraw', kind: 'link' },
    ];
    expect(drawingNames(entries)).toEqual(['drawing-2.excalidraw', 'drawing-10.excalidraw']);
  });
  it('is empty for an empty folder', () => {
    expect(drawingNames([])).toEqual([]);
  });
});

describe('nextDrawingName', () => {
  it('starts at 1', () => {
    expect(nextDrawingName([])).toBe('drawing-1.excalidraw');
  });
  it('takes the first free number, ignoring case', () => {
    expect(nextDrawingName(['drawing-1.excalidraw', 'Drawing-2.excalidraw', 'drawing-4.excalidraw'])).toBe('drawing-3.excalidraw');
  });
});

describe('drawPath', () => {
  it('puts every drawing in the drawings folder', () => {
    expect(drawPath('a.excalidraw')).toBe(`${DRAW_DIR}/a.excalidraw`);
  });
});
