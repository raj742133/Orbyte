import { describe, expect, it } from 'vitest';
import { DIAGRAM_NAME, diagramContext } from '../../src/main/agent/diagram-hint';

describe('diagramContext', () => {
  it.each(['draw a diagram of the login flow', 'make a flowchart', 'create an ER diagram', 'open excalidraw and add a mind map'])('adds the Excalidraw instruction for "%s"', (p) => {
    const c = diagramContext(p);
    expect(c.names).toEqual([DIAGRAM_NAME]);
    expect(c.lines).toHaveLength(1);
    expect(c.lines[0]).toContain('.excalidraw');
    expect(c.lines[0]).toContain('"type":"excalidraw"');
  });
  it.each(['fix the failing test', 'refactor the diagonal helper', 'add a button'])('adds nothing for "%s"', (p) => {
    expect(diagramContext(p)).toEqual({ lines: [], names: [] });
  });
  it('tells the agent to explore the real code first when the diagram is about the project', () => {
    for (const p of ['make an architecture diagram of my entire project', 'draw a diagram of the codebase modules', 'Sketch the architecture on a whiteboard']) {
      const c = diagramContext(p);
      expect(c.lines).toHaveLength(2);
      expect(c.lines[1]).toMatch(/Read, Glob and Grep/);
    }
    expect(diagramContext('draw a flowchart for a coffee order').lines).toHaveLength(1);
  });
});
