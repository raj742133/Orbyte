import { describe, expect, it } from 'vitest';
import { BOARD_TEMPLATES, templateScene } from '../../src/renderer/src/board-templates';
import { parseScene } from '../../src/renderer/src/excalidraw-scene';

type El = { id: string; type: string; containerId?: string | null; boundElements?: { id: string }[]; startBinding?: { elementId: string }; endBinding?: { elementId: string } };

describe('board templates', () => {
  it.each(BOARD_TEMPLATES.map((t) => [t.id, t] as const))('%s is a valid board whose links all point at something', (_id, t) => {
    const text = templateScene(t.build());
    expect(parseScene(text).ok).toBe(true);
    const els = JSON.parse(text).elements as El[];
    const ids = new Set(els.map((e) => e.id));
    expect(ids.size).toBe(els.length);
    const refs = els.flatMap((e) => [e.containerId, e.startBinding?.elementId, e.endBinding?.elementId, ...(e.boundElements ?? []).map((b) => b.id)]).filter(Boolean);
    expect(refs.length).toBeGreaterThan(0);
    for (const r of refs) expect(ids.has(r!), r!).toBe(true);
  });
});
