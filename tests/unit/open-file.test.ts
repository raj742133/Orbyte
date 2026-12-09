// open_file / [[open:...]] markers: parsing is pure and strips every marker; validation (RelPath, real file, line range)
// happens in openFileForAgent before any event is emitted.
import { describe, expect, it } from 'vitest';
import { CODE_LOCATE_REQUEST, extractOpenMarkers, MAX_OPEN_MARKERS, OPEN_MARKER_HINT, openFileForAgent } from '../../src/main/agent/open-file';
import { antigravityToolLines, needsOrbyteTools } from '../../src/main/agent/tool-hint';
import { EditorHighlightEvent, type EditorHighlightEvent as Ev } from '../../src/shared/schemas/editor';
import { isHighlightEvent } from '../../src/renderer/src/highlights';

const files = (m: Record<string, string>) => ({
  id: 'p1',
  read: async (rel: string) => {
    if (!(rel in m)) throw new Error('not found');
    return { content: m[rel]! };
  },
});

describe('extractOpenMarkers', () => {
  it('takes markers out and drops lines that held only markers', () => {
    const r = extractOpenMarkers('The toolbar is in EditorPane.\n[[open:src/renderer/src/EditorPane.tsx#L363-419]]\nSee also [[open:src/app.css#L12]] for styles.');
    expect(r.message).toBe('The toolbar is in EditorPane.\nSee also  for styles.');
    expect(r.refs).toEqual([
      { path: 'src/renderer/src/EditorPane.tsx', startLine: 363, endLine: 419 },
      { path: 'src/app.css', startLine: 12 },
    ]);
  });
  it('accepts L-prefixed ends and bare paths, and acts on at most MAX_OPEN_MARKERS', () => {
    const text = Array.from({ length: 5 }, (_, i) => `[[open:f${i}.ts#L1-L${i + 1}]]`).join('\n') + '\n[[open:README.md]]';
    const r = extractOpenMarkers(`hi\n${text}`);
    expect(r.message).toBe('hi');
    expect(r.refs).toHaveLength(MAX_OPEN_MARKERS);
    expect(r.refs[1]).toEqual({ path: 'f1.ts', startLine: 1, endLine: 2 });
  });
  it('leaves text without markers alone', () => {
    expect(extractOpenMarkers('plain [[not a marker]]')).toEqual({ message: 'plain [[not a marker]]', refs: [] });
  });
});

describe('openFileForAgent', () => {
  it('opens a file (no lines) or highlights a clamped range, emitting valid events', async () => {
    const out: Ev[] = [];
    const ws = files({ 'src/a.ts': 'a\nb\nc' });
    expect((await openFileForAgent(ws, { path: 'src\\a.ts' }, (e) => out.push(e))).ok).toBe(true);
    expect((await openFileForAgent(ws, { path: 'src/a.ts', startLine: 2, endLine: 99, label: 'here' }, (e) => out.push(e))).ok).toBe(true);
    expect((await openFileForAgent(ws, { path: 'src/a.ts', startLine: 3 }, (e) => out.push(e))).ok).toBe(true);
    expect(out.map((e) => EditorHighlightEvent.parse(e))).toMatchObject([
      { projectId: 'p1', path: 'src/a.ts', ranges: [], open: true, clear: false },
      { path: 'src/a.ts', ranges: [{ startLine: 2, endLine: 3, label: 'here' }], clear: false },
      { path: 'src/a.ts', ranges: [{ startLine: 3, endLine: 3 }] },
    ]);
    expect(out.every(isHighlightEvent)).toBe(true);
  });
  it('refuses paths outside the project, missing files and bad ranges without emitting', async () => {
    const out: Ev[] = [];
    const ws = files({ 'src/a.ts': 'a\nb' });
    for (const args of [
      { path: '../secret.txt' },
      { path: 'src/../../x' },
      { path: '/etc/passwd' },
      { path: 'C:\\Windows\\win.ini' },
      { path: 'missing.ts' },
      { path: 'src/a.ts', startLine: 9 },
      { path: 'src/a.ts', endLine: 2 },
      { path: 'src/a.ts', startLine: 2, endLine: 1 },
      { path: 'src/a.ts', extra: 1 },
      { path: 'src/a.ts', startLine: 0 },
    ]) expect((await openFileForAgent(ws, args, (e) => out.push(e))).ok, JSON.stringify(args)).toBe(false);
    expect(out).toEqual([]);
  });
});

describe('prompt hints', () => {
  it('code-location questions get the marker hint on Antigravity, without the "use Claude Code" note', () => {
    for (const p of ['where is the code of the toolbar of this tab', 'Which file handles login?', 'show me the function that saves', 'highlight the bug']) {
      expect(CODE_LOCATE_REQUEST.test(p), p).toBe(true);
      expect(antigravityToolLines(p)).toContain(OPEN_MARKER_HINT);
      expect(needsOrbyteTools(p)).toBe(false);
    }
    expect(antigravityToolLines('rename the button label')).not.toContain('[[open:');
    expect(needsOrbyteTools('add x to my to-do')).toBe(true);
  });
  it('the renderer shape check accepts open and rejects a non-boolean open', () => {
    expect(isHighlightEvent({ projectId: 'p', path: 'a.ts', clear: false, open: true, ranges: [] })).toBe(true);
    expect(isHighlightEvent({ projectId: 'p', path: 'a.ts', clear: false, open: 'yes', ranges: [] })).toBe(false);
  });
});
