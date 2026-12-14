import { describe, expect, it } from 'vitest';
import { parseInline, parseMarkdown, slugify } from '../../src/renderer/src/md-parse';
import { scrubHeaders } from '../../src/renderer/src/rest-history';

describe('parseMarkdown', () => {
  it('parses headings, paragraphs and rules', () => {
    const b = parseMarkdown('# Title\n\nSome text\nmore\n\n---\n\nSub\n===');
    expect(b[0]).toEqual({ t: 'h', level: 1, c: [{ t: 'text', v: 'Title' }] });
    expect(b[1]).toEqual({ t: 'p', c: [{ t: 'text', v: 'Some text\nmore' }] });
    expect(b[2]).toEqual({ t: 'hr' });
    expect(b[3]).toMatchObject({ t: 'h', level: 1 });
  });

  it('keeps fenced code verbatim, including markdown-looking lines', () => {
    const b = parseMarkdown('```ts\nconst a = 1;\n# not a heading\n```\nafter');
    expect(b[0]).toEqual({ t: 'code', lang: 'ts', v: 'const a = 1;\n# not a heading' });
    expect(b[1]).toMatchObject({ t: 'p' });
  });

  it('parses lists, ordered starts, nesting and task items', () => {
    const b = parseMarkdown('- one\n- [x] done\n  - nested\n\n3. three\n4. four');
    expect(b[0]).toMatchObject({ t: 'list', ordered: false });
    const list = b[0] as Extract<(typeof b)[number], { t: 'list' }>;
    expect(list.items).toHaveLength(2);
    expect(list.items[1]!.task).toBe(true);
    expect(list.items[1]!.c[1]).toMatchObject({ t: 'list' });
    expect(b[1]).toMatchObject({ t: 'list', ordered: true, start: 3 });
  });

  it('parses tables with alignment', () => {
    const b = parseMarkdown('| a | b |\n|:--|--:|\n| 1 | 2 |');
    expect(b[0]).toMatchObject({ t: 'table', align: ['left', 'right'] });
    expect((b[0] as { rows: unknown[] }).rows).toHaveLength(1);
  });

  it('parses block quotes and drops front matter', () => {
    const b = parseMarkdown('---\ntitle: x\n---\n> quoted\n> more');
    expect(b).toHaveLength(1);
    expect(b[0]).toMatchObject({ t: 'quote', c: [{ t: 'p' }] });
  });

  it('shows raw HTML as text, never as markup', () => {
    const b = parseMarkdown('<script>alert(1)</script>');
    expect(b[0]).toEqual({ t: 'p', c: [{ t: 'text', v: '<script>alert(1)</script>' }] });
  });
});

describe('parseInline', () => {
  it('parses emphasis, code, links and images', () => {
    expect(parseInline('a **b** *c* `d` ~~e~~')).toEqual([
      { t: 'text', v: 'a ' },
      { t: 'strong', c: [{ t: 'text', v: 'b' }] },
      { t: 'text', v: ' ' },
      { t: 'em', c: [{ t: 'text', v: 'c' }] },
      { t: 'text', v: ' ' },
      { t: 'code', v: 'd' },
      { t: 'text', v: ' ' },
      { t: 'del', c: [{ t: 'text', v: 'e' }] },
    ]);
    expect(parseInline('[x](./a.md) ![pic](i.png)')).toEqual([
      { t: 'link', href: './a.md', c: [{ t: 'text', v: 'x' }] },
      { t: 'text', v: ' ' },
      { t: 'img', alt: 'pic', src: 'i.png' },
    ]);
  });

  it('leaves snake_case words and escaped markers alone', () => {
    expect(parseInline('my_var_name')).toEqual([{ t: 'text', v: 'my_var_name' }]);
    expect(parseInline('\\*not em\\*')).toEqual([{ t: 'text', v: '*not em*' }]);
  });

  it('makes GitHub-style anchors', () => {
    expect(slugify('Hello, World! 2')).toBe('hello-world-2');
  });
});

describe('REST client history', () => {
  it('drops secret headers before saving', () => {
    expect(scrubHeaders('Accept: json\nAuthorization: Bearer x\nX-Api-Key: k\nGithub-Token: t\nCookie: c')).toBe('Accept: json');
  });
});
