// The TypeScript drawing helper from the Electron build, kept as the expected output for board-live.spec.ts.
// Board tools for the agent (Drift parity): read an Excalidraw board, add a note to it, or draw a flow from a Mermaid
// flowchart. Pure functions over the board's JSON text; the MCP layer reads and writes the files through the workspace
// (project folder only, .excalidraw only). Shapes Claude draws are tagged, so redrawing replaces only Claude's own shapes.
type El = Record<string, unknown> & { id: string; type: string; x: number; y: number; width: number; height: number; isDeleted?: boolean; customData?: Record<string, unknown> };
type Board = { type: 'excalidraw'; version: number; source: string; elements: El[]; appState: Record<string, unknown>; files: Record<string, unknown> };

export const MAX_BOARD_BYTES = 2 * 1024 * 1024;
const FLOW_TAG = 'orbyteFlow';

let seq = 0;
const rid = () => `o${Date.now().toString(36)}${(seq++).toString(36)}${Math.random().toString(36).slice(2, 7)}`;
const seed = () => Math.floor(Math.random() * 2 ** 31);
const base = (type: string, x: number, y: number, width: number, height: number, extra: Record<string, unknown> = {}): El => ({
  id: rid(), type, x, y, width, height, angle: 0, strokeColor: '#1e1e1e', backgroundColor: 'transparent', fillStyle: 'solid', strokeWidth: 2,
  strokeStyle: 'solid', roughness: 1, opacity: 100, groupIds: [], frameId: null, roundness: type === 'rectangle' ? { type: 3 } : null,
  seed: seed(), version: 1, versionNonce: seed(), isDeleted: false, boundElements: null, updated: Date.now(), link: null, locked: false, ...extra,
});
const text = (s: string, x: number, y: number, containerId: string | null, customData?: Record<string, unknown>): El =>
  base('text', x, y, Math.max(20, Math.min(400, s.length * 9)), 25 * (s.split('\n').length), {
    text: s, originalText: s, fontSize: 18, fontFamily: 5, textAlign: containerId ? 'center' : 'left', verticalAlign: containerId ? 'middle' : 'top',
    containerId, autoResize: true, lineHeight: 1.25, ...(customData ? { customData } : {}),
  });

export function parseBoard(json: string | null): Board {
  if (!json) return { type: 'excalidraw', version: 2, source: 'orbyte', elements: [], appState: { viewBackgroundColor: '#ffffff' }, files: {} };
  const b = JSON.parse(json) as Partial<Board>;
  if (!b || b.type !== 'excalidraw' || !Array.isArray(b.elements)) throw new Error('Not an Excalidraw board.');
  return { type: 'excalidraw', version: b.version ?? 2, source: b.source ?? 'orbyte', elements: b.elements as El[], appState: b.appState ?? {}, files: b.files ?? {} };
}
const live = (b: Board) => b.elements.filter((e) => !e.isDeleted);

/** A plain-text outline: labelled shapes, arrows between them and free notes with who wrote each. */
export function describeBoard(json: string): string {
  const els = live(parseBoard(json));
  const byId = new Map(els.map((e) => [e.id, e]));
  const label = (e: El | undefined): string => {
    if (!e) return '?';
    if (e.type === 'text') return String(e['text'] ?? '');
    const t = els.find((x) => x.type === 'text' && x['containerId'] === e.id);
    return t ? String(t['text'] ?? '') : `${e.type} ${e.id.slice(0, 6)}`;
  };
  const shapes = els.filter((e) => ['rectangle', 'ellipse', 'diamond'].includes(e.type)).map((e) => `- ${e.type} "${label(e)}"`);
  const arrows = els.filter((e) => e.type === 'arrow' || e.type === 'line').map((e) => {
    const s = (e['startBinding'] as { elementId?: string } | null)?.elementId;
    const t = (e['endBinding'] as { elementId?: string } | null)?.elementId;
    const own = els.find((x) => x.type === 'text' && x['containerId'] === e.id);
    return `- "${label(byId.get(s ?? ''))}" -> "${label(byId.get(t ?? ''))}"${own ? ` (${String(own['text'])})` : ''}`;
  });
  const notes = els.filter((e) => e.type === 'text' && !e['containerId']).map((e) => `- ${e.customData?.['author'] === 'claude' ? 'Claude' : 'User'}: ${String(e['text'] ?? '').replace(/^Claude: /, '')}`);
  const out = [`Shapes (${shapes.length}):`, ...shapes, `Arrows (${arrows.length}):`, ...arrows, `Notes (${notes.length}):`, ...notes].join('\n');
  return out.length > 20000 ? `${out.slice(0, 20000)}\n[truncated]` : out;
}

const bottom = (b: Board) => live(b).reduce((m, e) => Math.max(m, e.y + e.height), 0);

export function addNote(json: string | null, note: string): string {
  const b = parseBoard(json);
  const els = live(b);
  const left = els.length ? Math.min(...els.map((e) => e.x)) : 0;
  b.elements.push(text(`Claude: ${note.trim()}`, left, bottom(b) + 40, null, { author: 'claude' }));
  return JSON.stringify(b, null, 2);
}

type Node = { id: string; label: string; shape: 'rectangle' | 'ellipse' | 'diamond' };
/** The flowchart subset: "flowchart TD|LR" or "graph TD|LR", nodes A[x] A(x) A((x)) A{x}, edges --> --- -.-> ==> with |labels|. */
export function parseMermaid(src: string): { dir: 'TD' | 'LR'; nodes: Node[]; edges: { from: string; to: string; label: string }[] } {
  const lines = src.split(/\r?\n|;/).map((l) => l.trim()).filter((l) => l && !l.startsWith('%%'));
  let dir: 'TD' | 'LR' = 'TD';
  let headed = false;
  const nodes = new Map<string, Node>();
  const edges: { from: string; to: string; label: string }[] = [];
  const NODE = /^([A-Za-z0-9_]+)\s*(?:\(\((.+?)\)\)|\[(.+?)\]|\((.+?)\)|\{(.+?)\})?/;
  const node = (s: string): string | null => {
    const m = NODE.exec(s.trim());
    if (!m) return null;
    const id = m[1]!;
    const label = (m[2] ?? m[3] ?? m[4] ?? m[5] ?? '').replace(/^"|"$/g, '');
    const shape = m[2] || m[4] ? 'ellipse' : m[5] ? 'diamond' : 'rectangle';
    const had = nodes.get(id);
    if (!had || (label && !had.label)) nodes.set(id, { id, label: label || had?.label || id, shape: label || !had ? shape : had.shape });
    return id;
  };
  for (const l of lines) {
    const head = /^(?:flowchart|graph)\s+(TD|TB|LR|RL|BT)\b/i.exec(l);
    if (head) {
      headed = true;
      dir = /LR|RL/i.test(head[1]!) ? 'LR' : 'TD';
      continue;
    }
    const parts = l.split(/\s*(?:-->|---|-\.->|==>)\s*(?:\|([^|]*)\|\s*)?/);
    if (parts.length >= 3) {
      // split with a capture group interleaves labels: [node, label, node, label, node...]
      for (let i = 0; i + 2 < parts.length; i += 2) {
        const a = node(parts[i] ?? '');
        const b = node(parts[i + 2] ?? '');
        if (a && b) edges.push({ from: a, to: b, label: (parts[i + 1] ?? '').trim() });
      }
    } else node(l);
  }
  if (!headed && !edges.length) return { dir, nodes: [], edges: [] };
  return { dir, nodes: [...nodes.values()].slice(0, 80), edges: edges.slice(0, 160) };
}

/** Replaces Claude's earlier flow on the board (not the user's shapes) with this one, laid out by levels. */
export function drawFlow(json: string | null, mermaid: string): string {
  const b = parseBoard(json);
  const { dir, nodes, edges } = parseMermaid(mermaid);
  if (!nodes.length) throw new Error('No nodes found. Use a Mermaid flowchart, for example: flowchart TD; A[Start] --> B[End]');
  b.elements = b.elements.filter((e) => !e.customData?.[FLOW_TAG]);
  const level = new Map<string, number>(nodes.map((n) => [n.id, 0]));
  for (let pass = 0; pass < nodes.length; pass++) for (const e of edges) if ((level.get(e.to) ?? 0) <= (level.get(e.from) ?? 0) && e.from !== e.to) level.set(e.to, Math.min(nodes.length, (level.get(e.from) ?? 0) + 1));
  const rows = new Map<number, Node[]>();
  for (const n of nodes) rows.set(level.get(n.id)!, [...(rows.get(level.get(n.id)!) ?? []), n]);
  const ox = live(b).length ? Math.max(...live(b).map((e) => e.x + e.width)) + 120 : 0;
  const tag = { [FLOW_TAG]: true, author: 'claude' };
  const W = 200, H = 70;
  const boxes = new Map<string, El>();
  for (const [lv, row] of rows) {
    row.forEach((n, i) => {
      const x = ox + (dir === 'TD' ? i * (W + 60) : lv * (W + 100));
      const y = dir === 'TD' ? lv * (H + 90) : i * (H + 60);
      const box = base(n.shape, x, y, W, H, { customData: tag, backgroundColor: n.shape === 'diamond' ? '#fff3bf' : '#e7f5ff' });
      const t = text(n.label, x + 10, y + H / 2 - 12, box.id, tag);
      box['boundElements'] = [{ type: 'text', id: t.id }];
      boxes.set(n.id, box);
      b.elements.push(box, t);
    });
  }
  for (const e of edges) {
    const s = boxes.get(e.from), t = boxes.get(e.to);
    if (!s || !t) continue;
    const sx = s.x + (dir === 'TD' ? W / 2 : W), sy = s.y + (dir === 'TD' ? H : H / 2);
    const tx = t.x + (dir === 'TD' ? W / 2 : 0), ty = t.y + (dir === 'TD' ? 0 : H / 2);
    const a = base('arrow', sx, sy, Math.abs(tx - sx), Math.abs(ty - sy), {
      customData: tag, points: [[0, 0], [tx - sx, ty - sy]], lastCommittedPoint: null, startArrowhead: null, endArrowhead: 'arrow',
      startBinding: { elementId: s.id, focus: 0, gap: 4 }, endBinding: { elementId: t.id, focus: 0, gap: 4 }, roundness: { type: 2 },
    });
    for (const box of [s, t]) box['boundElements'] = [...((box['boundElements'] as unknown[]) ?? []), { type: 'arrow', id: a.id }];
    b.elements.push(a);
    if (e.label) {
      const lt = text(e.label, sx + (tx - sx) / 2 - 20, sy + (ty - sy) / 2 - 12, a.id, tag);
      a['boundElements'] = [{ type: 'text', id: lt.id }];
      b.elements.push(lt);
    }
  }
  return JSON.stringify(b, null, 2);
}
