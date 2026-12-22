// A small Markdown parser for the editor's preview. It builds a plain tree that MarkdownPreview turns into React
// elements, so nothing from the document is ever inserted as HTML: raw HTML in the file shows as text, links are
// shown (with their address) but never navigated from the preview, and images are not loaded.

export type Inline =
  | { t: 'text'; v: string }
  | { t: 'code'; v: string }
  | { t: 'strong'; c: Inline[] }
  | { t: 'em'; c: Inline[] }
  | { t: 'del'; c: Inline[] }
  | { t: 'link'; href: string; c: Inline[] }
  | { t: 'img'; alt: string; src: string };

export type Block =
  | { t: 'h'; level: number; c: Inline[] }
  | { t: 'p'; c: Inline[] }
  | { t: 'code'; lang: string; v: string }
  | { t: 'quote'; c: Block[] }
  | { t: 'list'; ordered: boolean; start: number; items: { task: boolean | null; c: Block[] }[] }
  | { t: 'hr' }
  | { t: 'table'; head: Inline[][]; align: ('left' | 'center' | 'right' | null)[]; rows: Inline[][][] };

const INLINE = /(`+)([\s\S]*?[^`])\1(?!`)|!\[([^\]]*)\]\(([^)\s]*)(?:\s+"[^"]*")?\)|\[([^\]]+)\]\(([^)\s]*)(?:\s+"[^"]*")?\)|(\*\*|__)(?=\S)([\s\S]*?\S)\7|(\*|_)(?=\S)([\s\S]*?\S)\9|~~(?=\S)([\s\S]*?\S)~~|<(https?:\/\/[^\s>]+)>/;

export function parseInline(src: string): Inline[] {
  const out: Inline[] = [];
  let rest = src;
  const text = (raw: string) => {
    const v = raw.replace(/\\([\\`*_{}[\]()#+\-.!~|>])/g, '$1');
    if (!v) return;
    const last = out[out.length - 1];
    if (last?.t === 'text') last.v += v;
    else out.push({ t: 'text', v });
  };
  while (rest) {
    const m = INLINE.exec(rest);
    if (!m) {
      text(rest);
      break;
    }
    // A backslash escape before the match keeps it literal.
    if (m.index > 0 && rest[m.index - 1] === '\\') {
      text(rest.slice(0, m.index - 1) + rest[m.index]);
      rest = rest.slice(m.index + 1);
      continue;
    }
    text(rest.slice(0, m.index));
    if (m[1]) out.push({ t: 'code', v: m[2]!.replace(/^ (.*) $/, '$1') });
    else if (m[4] !== undefined && m[0].startsWith('!')) out.push({ t: 'img', alt: m[3] ?? '', src: m[4] });
    else if (m[5] !== undefined) out.push({ t: 'link', href: m[6] ?? '', c: parseInline(m[5]) });
    else if (m[7]) out.push({ t: 'strong', c: parseInline(m[8]!) });
    else if (m[9]) {
      // An underscore inside a word (snake_case) is not emphasis.
      const before = rest[m.index - 1];
      const after = rest[m.index + m[0].length];
      if (m[9] === '_' && ((before && /\w/.test(before)) || (after && /\w/.test(after)))) text(m[0]);
      else out.push({ t: 'em', c: parseInline(m[10]!) });
    } else if (m[11]) out.push({ t: 'del', c: parseInline(m[11]) });
    else if (m[12]) out.push({ t: 'link', href: m[12], c: [{ t: 'text', v: m[12] }] });
    rest = rest.slice(m.index + m[0].length);
  }
  return out;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR = /^ {0,3}([-*_])(\s*\1){2,}\s*$/;
const LIST = /^( {0,3})([-*+]|\d{1,9}[.)])\s+(.*)$/;
const QUOTE = /^ {0,3}>\s?(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

const cells = (line: string) =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, '|'));

export function parseMarkdown(src: string, { frontMatter = true } = {}): Block[] {
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  // Front matter (--- ... --- at the very top) is not part of the rendered page.
  if (frontMatter && lines[0] === '---') {
    const end = lines.indexOf('---', 1);
    if (end > 0) lines.splice(0, end + 1);
  }
  return parseBlocks(lines);
}

function parseBlocks(lines: string[]): Block[] {
  const out: Block[] = [];
  let i = 0;
  let para: string[] = [];
  const flush = () => {
    if (para.length) out.push({ t: 'p', c: parseInline(para.join('\n').trim()) });
    para = [];
  };
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      flush();
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      flush();
      const close = new RegExp(`^ {0,3}${fence[1]![0]}{${fence[1]!.length},}\\s*$`);
      const body: string[] = [];
      i++;
      while (i < lines.length && !close.test(lines[i]!)) body.push(lines[i++]!);
      i++;
      out.push({ t: 'code', lang: fence[2] ?? '', v: body.join('\n') });
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      flush();
      out.push({ t: 'h', level: h[1]!.length, c: parseInline(h[2]!) });
      i++;
      continue;
    }
    // Setext headings: a paragraph line underlined with === or ---.
    if (para.length === 1 && /^ {0,3}(=+|-+)\s*$/.test(line)) {
      out.push({ t: 'h', level: line.trim()[0] === '=' ? 1 : 2, c: parseInline(para[0]!.trim()) });
      para = [];
      i++;
      continue;
    }
    if (HR.test(line)) {
      flush();
      out.push({ t: 'hr' });
      i++;
      continue;
    }
    if (QUOTE.test(line)) {
      flush();
      const body: string[] = [];
      while (i < lines.length && lines[i]!.trim() && QUOTE.test(lines[i]!)) body.push(QUOTE.exec(lines[i++]!)![1]!);
      out.push({ t: 'quote', c: parseBlocks(body) });
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]!) && lines[i + 1]!.includes('-')) {
      flush();
      const head = cells(line);
      const align = cells(lines[i + 1]!).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : null));
      i += 2;
      const rows: Inline[][][] = [];
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes('|')) rows.push(cells(lines[i++]!).map(parseInline));
      out.push({ t: 'table', head: head.map(parseInline), align, rows });
      continue;
    }
    const li = LIST.exec(line);
    if (li && (para.length === 0 || !/^\d/.test(li[2]!) || li[2]!.startsWith('1'))) {
      flush();
      const ordered = /^\d/.test(li[2]!);
      const start = ordered ? parseInt(li[2]!, 10) : 1;
      const items: { task: boolean | null; c: Block[] }[] = [];
      while (i < lines.length) {
        const m = LIST.exec(lines[i]!);
        if (!m || /^\d/.test(m[2]!) !== ordered) break;
        const indent = m[1]!.length + m[2]!.length + 1;
        const body = [m[3]!];
        i++;
        // Continuation lines: indented under the item, or a lazy paragraph line right after it.
        while (i < lines.length) {
          const l = lines[i]!;
          if (!l.trim()) {
            const next = lines[i + 1];
            if (next !== undefined && /^\s+/.test(next) && next.trim()) {
              body.push('');
              i++;
              continue;
            }
            break;
          }
          if (LIST.exec(l) && l.search(/\S/) < indent) break;
          if (/^\s/.test(l)) body.push(l.replace(new RegExp(`^ {0,${indent}}`), ''));
          else if (!FENCE.test(l) && !HEADING.test(l) && !QUOTE.test(l) && !HR.test(l)) body.push(l);
          else break;
          i++;
        }
        const task = /^\[([ xX])\]\s+/.exec(body[0]!);
        if (task) body[0] = body[0]!.slice(task[0].length);
        items.push({ task: task ? task[1] !== ' ' : null, c: parseBlocks(body) });
        while (i < lines.length && !lines[i]!.trim() && LIST.test(lines[i + 1] ?? '')) i++;
      }
      out.push({ t: 'list', ordered, start, items });
      continue;
    }
    para.push(line);
    i++;
  }
  flush();
  return out;
}

/** Plain text of inline content (heading ids, alt text). */
export const inlineText = (c: Inline[]): string =>
  c.map((n) => (n.t === 'text' || n.t === 'code' ? n.v : n.t === 'img' ? n.alt : inlineText(n.c))).join('');

/** GitHub-style heading anchor. */
export const slugify = (s: string): string =>
  s
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-');
