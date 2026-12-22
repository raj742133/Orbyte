// Starting points for a new board. Pure data in Excalidraw's own scene format; Excalidraw's `restore` fills in the rest on open.

type El = Record<string, unknown> & { id: string };
interface Box { id: string; x: number; y: number; w: number; h: number; label: string; fill?: string; shape?: 'rectangle' | 'ellipse' | 'diamond' }

const INK = '#1e1e1e';
const FILL = { blue: '#a5d8ff', green: '#b2f2bb', yellow: '#ffec99', red: '#ffc9c9', violet: '#d0bfff', grey: '#e9ecef' };

const text = (id: string, label: string, cx: number, cy: number, size: number, containerId: string | null): El => {
  const lines = label.split('\n');
  const width = Math.max(...lines.map((l) => l.length)) * size * 0.55;
  const height = lines.length * size * 1.25;
  return {
    id, type: 'text', x: cx - width / 2, y: cy - height / 2, width, height, text: label, originalText: label, fontSize: size, fontFamily: 5,
    textAlign: 'center', verticalAlign: 'middle', lineHeight: 1.25, strokeColor: INK, containerId,
  };
};

const boxes = (list: Box[], links: Array<[string, string]>): El[] => {
  const byId = new Map(list.map((b) => [b.id, b]));
  const arrowIds = links.map(([a, b]) => `${a}-${b}`);
  const out: El[] = list.flatMap((b) => [
    {
      id: b.id, type: b.shape ?? 'rectangle', x: b.x, y: b.y, width: b.w, height: b.h, strokeColor: INK, backgroundColor: b.fill ?? 'transparent', fillStyle: 'solid', roughness: 1,
      ...(b.shape ? {} : { roundness: { type: 3 } }),
      boundElements: [{ id: `${b.id}-label`, type: 'text' }, ...links.flatMap(([from, to], i) => (from === b.id || to === b.id ? [{ id: arrowIds[i], type: 'arrow' }] : []))],
    },
    text(`${b.id}-label`, b.label, b.x + b.w / 2, b.y + b.h / 2, 20, b.id),
  ]);
  links.forEach(([from, to], i) => {
    const a = byId.get(from)!;
    const b = byId.get(to)!;
    const [ax, ay, bx, by] = [a.x + a.w / 2, a.y + a.h / 2, b.x + b.w / 2, b.y + b.h / 2];
    // Leave from the side that faces the target.
    const across = Math.abs(bx - ax) - (a.w + b.w) / 2 >= Math.abs(by - ay) - (a.h + b.h) / 2;
    const start = across ? { x: ax + (Math.sign(bx - ax) * a.w) / 2, y: ay } : { x: ax, y: ay + (Math.sign(by - ay) * a.h) / 2 };
    const end = across ? { x: bx - (Math.sign(bx - ax) * b.w) / 2, y: by } : { x: bx, y: by - (Math.sign(by - ay) * b.h) / 2 };
    out.push({
      id: `${from}-${to}`, type: 'arrow', x: start.x, y: start.y, width: Math.abs(end.x - start.x), height: Math.abs(end.y - start.y), points: [[0, 0], [end.x - start.x, end.y - start.y]],
      strokeColor: INK, endArrowhead: 'arrow', startBinding: { elementId: from, focus: 0, gap: 4 }, endBinding: { elementId: to, focus: 0, gap: 4 },
    });
  });
  return out;
};

const kanban = (): El[] =>
  ([
    { name: 'To do', fill: FILL.yellow, cards: ['Write the brief', 'Pick a name', 'Sketch a layout'] },
    { name: 'Doing', fill: FILL.blue, cards: ['Set up the project'] },
    { name: 'Done', fill: FILL.green, cards: ['Collect ideas'] },
  ]).flatMap(({ name, fill, cards }, i) => {
    const x = i * 280;
    return [
      { id: `col-${i}`, type: 'rectangle', x, y: 0, width: 250, height: 460, strokeColor: '#868e96', backgroundColor: 'transparent', roundness: { type: 3 }, roughness: 0 },
      text(`col-${i}-title`, name, x + 125, 32, 24, null),
      ...boxes(cards.map((label, n) => ({ id: `card-${i}-${n}`, x: x + 16, y: 70 + n * 96, w: 218, h: 80, label, fill })), []),
    ];
  });

const flow = (): El[] =>
  boxes(
    [
      { id: 'start', x: 0, y: 0, w: 200, h: 80, label: 'Start', fill: FILL.green, shape: 'ellipse' },
      { id: 'step', x: 0, y: 150, w: 200, h: 80, label: 'Do something', fill: FILL.blue },
      { id: 'check', x: -10, y: 300, w: 220, h: 130, label: 'Did it work?', fill: FILL.yellow, shape: 'diamond' },
      { id: 'fix', x: 310, y: 325, w: 180, h: 80, label: 'Fix it', fill: FILL.red },
      { id: 'end', x: 0, y: 500, w: 200, h: 80, label: 'Done', fill: FILL.green, shape: 'ellipse' },
    ],
    [['start', 'step'], ['step', 'check'], ['check', 'fix'], ['check', 'end']],
  );

const architecture = (): El[] =>
  boxes(
    [
      { id: 'user', x: 0, y: 130, w: 150, h: 80, label: 'User', fill: FILL.grey, shape: 'ellipse' },
      { id: 'web', x: 250, y: 130, w: 180, h: 80, label: 'Web app', fill: FILL.blue },
      { id: 'api', x: 530, y: 130, w: 180, h: 80, label: 'API', fill: FILL.violet },
      { id: 'db', x: 820, y: 40, w: 180, h: 80, label: 'Database', fill: FILL.green },
      { id: 'jobs', x: 820, y: 220, w: 180, h: 80, label: 'Background jobs', fill: FILL.yellow },
    ],
    [['user', 'web'], ['web', 'api'], ['api', 'db'], ['api', 'jobs']],
  );

export const BOARD_TEMPLATES = [
  { id: 'kanban', label: 'Kanban', build: kanban },
  { id: 'flow', label: 'Flowchart', build: flow },
  { id: 'architecture', label: 'System map', build: architecture },
] as const;

export const templateScene = (elements: El[]): string =>
  JSON.stringify({ type: 'excalidraw', version: 2, source: 'orbyte', elements, appState: { viewBackgroundColor: '#ffffff' }, files: {} }, null, 2);
