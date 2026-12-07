import { describe, expect, it } from 'vitest';
import { addNote, describeBoard, drawFlow, parseMermaid } from '../../src/main/boards';

describe('board tools', () => {
  it('parses a Mermaid flowchart subset', () => {
    const m = parseMermaid('flowchart LR\n  A[Start] --> B{Ok?}\n  B -->|yes| C(Done)\n  B -->|no| A');
    expect(m.dir).toBe('LR');
    expect(m.nodes.map((n) => [n.id, n.label, n.shape])).toEqual([['A', 'Start', 'rectangle'], ['B', 'Ok?', 'diamond'], ['C', 'Done', 'ellipse']]);
    expect(m.edges).toEqual([{ from: 'A', to: 'B', label: '' }, { from: 'B', to: 'C', label: 'yes' }, { from: 'B', to: 'A', label: 'no' }]);
  });
  it('draws a flow, reads it back, and redraws only Claude shapes', () => {
    const user = JSON.stringify({ type: 'excalidraw', version: 2, source: 'x', elements: [{ id: 'u1', type: 'text', x: 0, y: 0, width: 50, height: 20, text: 'my question', containerId: null }], appState: {}, files: {} });
    const one = drawFlow(user, 'graph TD; A[Login] --> B[Home]');
    const d = describeBoard(one);
    expect(d).toContain('rectangle "Login"');
    expect(d).toContain('"Login" -> "Home"');
    expect(d).toContain('User: my question');
    const two = drawFlow(one, 'graph TD; X[Only] --> Y[New]');
    expect(describeBoard(two)).not.toContain('Login');
    expect(describeBoard(two)).toContain('User: my question');
  });
  it('adds a note signed by Claude, also to a new board', () => {
    expect(describeBoard(addNote(null, 'Check the retry path'))).toContain('Claude: Check the retry path');
  });
  it('rejects non-boards and empty flows', () => {
    expect(() => describeBoard('{"type":"other"}')).toThrow(/Excalidraw/);
    expect(() => drawFlow(null, 'hello')).toThrow(/No nodes/);
  });
});
