/// <reference lib="dom" />
// File viewers, pure part: which viewer a path opens in, and parsers that turn .xlsx/.csv, .docx, .pptx and .ipynb
// into plain data the viewer renders with React (no HTML from the file is ever injected). Office files are zip
// archives of XML: they are unzipped with fflate and read with DOMParser. Files are untrusted; sizes are capped.
import { strFromU8, unzipSync } from 'fflate';
import type { ExtensionId } from '../../shared/extensions';

export type ViewerKind = 'image' | 'excel' | 'word' | 'powerpoint' | 'jupyter';
const KIND_BY_EXT: Record<string, ViewerKind> = {
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', bmp: 'image', ico: 'image', svg: 'image', avif: 'image',
  xlsx: 'excel', xlsm: 'excel', csv: 'excel', tsv: 'excel',
  docx: 'word', pptx: 'powerpoint', ipynb: 'jupyter',
};
export const EXTENSION_FOR_VIEWER: Record<ViewerKind, ExtensionId> = { image: 'images', excel: 'excel', word: 'word', powerpoint: 'powerpoint', jupyter: 'jupyter' };
export function viewerKind(path: string): ViewerKind | null {
  return KIND_BY_EXT[path.split('.').pop()?.toLowerCase() ?? ''] ?? null;
}
/** Files that are text and can also be opened in the text editor (CSV, TSV, SVG, notebooks). */
export function viewerHasText(path: string): boolean {
  return /\.(csv|tsv|svg|ipynb)$/i.test(path);
}
const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon', svg: 'image/svg+xml', avif: 'image/avif' };
export function imageMime(path: string): string {
  return MIME[path.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';
}

const MAX_ROWS = 2000;
const MAX_COLS = 100;
const MAX_UNZIPPED = 80 * 1024 * 1024;

function unzip(bytes: Uint8Array, want: (name: string) => boolean): Record<string, Uint8Array> {
  let total = 0;
  return unzipSync(bytes, {
    filter: (f) => {
      if (!want(f.name)) return false;
      total += f.originalSize;
      if (total > MAX_UNZIPPED) throw new Error('The file is too large to show.');
      return true;
    },
  });
}
const xml = (u: Uint8Array | undefined) => (u ? new DOMParser().parseFromString(strFromU8(u), 'application/xml') : null);
const byLocal = (root: Document | Element, name: string) => Array.from(root.getElementsByTagNameNS('*', name));

// ------------------------------------------------------------------------------------------------ spreadsheets
export interface Sheet {
  name: string;
  rows: string[][];
  truncated: boolean;
}

/** CSV/TSV text to rows (quotes, doubled quotes and newlines inside quotes handled). */
export function parseDelimited(text: string, sep = ','): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') (cell += '"'), i++;
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === sep) row.push(cell), (cell = '');
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell), rows.push(row), (row = []), (cell = '');
      if (rows.length >= MAX_ROWS) return rows;
    } else cell += c;
  }
  if (cell !== '' || row.length) row.push(cell), rows.push(row);
  return rows;
}

/** "B12" -> column index 1. */
export function colIndex(ref: string): number {
  const letters = /^[A-Z]+/.exec(ref)?.[0] ?? 'A';
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export function parseXlsx(bytes: Uint8Array): Sheet[] {
  const files = unzip(bytes, (n) => n === 'xl/workbook.xml' || n === 'xl/sharedStrings.xml' || n === 'xl/_rels/workbook.xml.rels' || /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
  const shared = (() => {
    const d = xml(files['xl/sharedStrings.xml']);
    return d ? byLocal(d, 'si').map((si) => byLocal(si, 't').map((t) => t.textContent ?? '').join('')) : [];
  })();
  const wb = xml(files['xl/workbook.xml']);
  const rels = xml(files['xl/_rels/workbook.xml.rels']);
  const target = new Map<string, string>();
  if (rels) for (const r of byLocal(rels, 'Relationship')) target.set(r.getAttribute('Id') ?? '', (r.getAttribute('Target') ?? '').replace(/^\/?(xl\/)?/, 'xl/'));
  const sheets = wb ? byLocal(wb, 'sheet') : [];
  const out: Sheet[] = [];
  sheets.forEach((s, i) => {
    const rid = s.getAttribute('r:id') ?? Array.from(s.attributes).find((a) => a.localName === 'id')?.value ?? '';
    const path = target.get(rid) ?? `xl/worksheets/sheet${i + 1}.xml`;
    const d = xml(files[path]);
    if (!d) return;
    const rows: string[][] = [];
    let truncated = false;
    for (const r of byLocal(d, 'row')) {
      const rowNo = Number(r.getAttribute('r') ?? rows.length + 1) - 1;
      if (rowNo >= MAX_ROWS) {
        truncated = true;
        break;
      }
      const cells: string[] = [];
      for (const c of byLocal(r, 'c')) {
        const ci = colIndex(c.getAttribute('r') ?? 'A');
        if (ci >= MAX_COLS) {
          truncated = true;
          continue;
        }
        const t = c.getAttribute('t');
        const v = byLocal(c, 'v')[0]?.textContent ?? '';
        const value = t === 's' ? shared[Number(v)] ?? '' : t === 'inlineStr' ? byLocal(c, 't').map((x) => x.textContent ?? '').join('') : t === 'b' ? (v === '1' ? 'TRUE' : 'FALSE') : v;
        cells[ci] = value;
      }
      rows[rowNo] = Array.from(cells, (x) => x ?? '');
    }
    out.push({ name: s.getAttribute('name') ?? `Sheet${i + 1}`, rows: Array.from(rows, (x) => x ?? []), truncated });
  });
  return out;
}

// ------------------------------------------------------------------------------------------------ Word
export type DocRun = { text: string; bold?: boolean; italic?: boolean; underline?: boolean };
export type DocBlock = { type: 'p'; level: number; list: boolean; runs: DocRun[] } | { type: 'table'; rows: string[][] };

export function parseDocx(bytes: Uint8Array): DocBlock[] {
  const files = unzip(bytes, (n) => n === 'word/document.xml');
  const d = xml(files['word/document.xml']);
  if (!d) throw new Error('This is not a Word document.');
  const body = byLocal(d, 'body')[0];
  if (!body) return [];
  const out: DocBlock[] = [];
  const para = (p: Element): DocBlock => {
    const style = byLocal(p, 'pStyle')[0]?.getAttribute('w:val') ?? '';
    const h = /^(?:Heading|heading)\s?(\d)$/.exec(style) ?? (style === 'Title' ? ['', '1'] : null);
    const runs: DocRun[] = [];
    for (const r of byLocal(p, 'r')) {
      const text = Array.from(r.childNodes)
        .map((n) => ((n as Element).localName === 't' ? n.textContent ?? '' : (n as Element).localName === 'tab' ? '\t' : (n as Element).localName === 'br' ? '\n' : ''))
        .join('');
      if (!text) continue;
      const pr = byLocal(r, 'rPr')[0];
      runs.push({ text, ...(pr && byLocal(pr, 'b').length ? { bold: true } : {}), ...(pr && byLocal(pr, 'i').length ? { italic: true } : {}), ...(pr && byLocal(pr, 'u').length ? { underline: true } : {}) });
    }
    return { type: 'p', level: h ? Number(h[1]) : 0, list: byLocal(p, 'numPr').length > 0, runs };
  };
  for (const child of Array.from(body.children)) {
    if (out.length > 5000) break;
    if (child.localName === 'p') out.push(para(child));
    else if (child.localName === 'tbl') {
      const rows = byLocal(child, 'tr')
        .slice(0, MAX_ROWS)
        .map((tr) => byLocal(tr, 'tc').slice(0, MAX_COLS).map((tc) => byLocal(tc, 't').map((t) => t.textContent ?? '').join('')));
      out.push({ type: 'table', rows });
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ PowerPoint
export interface Slide {
  n: number;
  paragraphs: string[];
  images: { mime: string; base64: string }[];
}
const bytesToBase64 = (u: Uint8Array) => {
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
};

export function parsePptx(bytes: Uint8Array): Slide[] {
  const files = unzip(bytes, (n) => /^ppt\/slides\/slide\d+\.xml$/.test(n) || /^ppt\/slides\/_rels\/slide\d+\.xml\.rels$/.test(n) || /^ppt\/media\/[^/]+\.(png|jpe?g|gif)$/i.test(n));
  const nums = Object.keys(files)
    .map((n) => /^ppt\/slides\/slide(\d+)\.xml$/.exec(n)?.[1])
    .filter((x): x is string => !!x)
    .map(Number)
    .sort((a, b) => a - b);
  return nums.slice(0, 500).map((n) => {
    const d = xml(files[`ppt/slides/slide${n}.xml`])!;
    const paragraphs = byLocal(d, 'p')
      .map((p) => byLocal(p, 't').map((t) => t.textContent ?? '').join(''))
      .filter((t) => t.trim());
    const rels = xml(files[`ppt/slides/_rels/slide${n}.xml.rels`]);
    const images: Slide['images'] = [];
    if (rels) {
      for (const r of byLocal(rels, 'Relationship')) {
        const t = r.getAttribute('Target') ?? '';
        const m = /media\/([^/]+\.(png|jpe?g|gif))$/i.exec(t);
        const data = m ? files[`ppt/media/${m[1]}`] : undefined;
        if (data && data.length < 8 * 1024 * 1024 && images.length < 6) images.push({ mime: /png$/i.test(m![2]!) ? 'image/png' : /gif$/i.test(m![2]!) ? 'image/gif' : 'image/jpeg', base64: bytesToBase64(data) });
      }
    }
    return { n, paragraphs, images };
  });
}

// ------------------------------------------------------------------------------------------------ Jupyter
export type NbOutput = { kind: 'text'; text: string } | { kind: 'image'; mime: string; base64: string } | { kind: 'html'; html: string } | { kind: 'error'; text: string };
export interface NbCell {
  type: 'markdown' | 'code' | 'raw';
  source: string;
  count: number | null;
  outputs: NbOutput[];
}
const joinSrc = (v: unknown) => (Array.isArray(v) ? v.join('') : typeof v === 'string' ? v : '');
const ANSI = /\u001b\[[0-9;]*m/g;

export function parseNotebook(text: string): { language: string; cells: NbCell[] } {
  const nb = JSON.parse(text) as { cells?: unknown[]; metadata?: { language_info?: { name?: string }; kernelspec?: { language?: string } } };
  if (!nb || !Array.isArray(nb.cells)) throw new Error('This is not a Jupyter notebook.');
  const language = nb.metadata?.language_info?.name ?? nb.metadata?.kernelspec?.language ?? 'python';
  const cells = nb.cells.slice(0, 2000).map((c): NbCell => {
    const o = (c ?? {}) as Record<string, unknown>;
    const type = o['cell_type'] === 'markdown' ? 'markdown' : o['cell_type'] === 'raw' ? 'raw' : 'code';
    const outputs: NbOutput[] = [];
    for (const out of Array.isArray(o['outputs']) ? (o['outputs'] as Record<string, unknown>[]).slice(0, 50) : []) {
      const ot = out['output_type'];
      if (ot === 'stream') outputs.push({ kind: 'text', text: joinSrc(out['text']).slice(0, 100_000) });
      else if (ot === 'error') outputs.push({ kind: 'error', text: (Array.isArray(out['traceback']) ? (out['traceback'] as string[]).join('\n') : String(out['evalue'] ?? '')).replace(ANSI, '').slice(0, 50_000) });
      else if (ot === 'execute_result' || ot === 'display_data') {
        const data = (out['data'] ?? {}) as Record<string, unknown>;
        const img = ['image/png', 'image/jpeg', 'image/gif'].find((m) => typeof data[m] === 'string' || Array.isArray(data[m]));
        if (img) outputs.push({ kind: 'image', mime: img, base64: joinSrc(data[img]).replace(/\s+/g, '') });
        else if (data['text/html'] !== undefined) outputs.push({ kind: 'html', html: joinSrc(data['text/html']).slice(0, 500_000) });
        else if (data['text/plain'] !== undefined) outputs.push({ kind: 'text', text: joinSrc(data['text/plain']).slice(0, 100_000) });
      }
    }
    return { type, source: joinSrc(o['source']), count: typeof o['execution_count'] === 'number' ? o['execution_count'] : null, outputs };
  });
  return { language, cells };
}
