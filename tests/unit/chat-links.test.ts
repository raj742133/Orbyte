import { describe, expect, it } from 'vitest';
import { fileIndex, matchFile } from '../../src/renderer/src/chat-links';
import { toTokens, tokenKind } from '../../src/renderer/src/code-tokens';
import { parseMarkdown } from '../../src/renderer/src/md-parse';

const index = fileIndex(['src/math.ts', 'src/App.tsx', 'web/index.ts', 'api/index.ts', 'README.md', 'Makefile']);

describe('file names in replies', () => {
  it('finds a file by path or unique name, with its line', () => {
    expect(matchFile('src/math.ts', index)).toEqual({ path: 'src/math.ts' });
    expect(matchFile('src\\math.ts', index)).toEqual({ path: 'src/math.ts' });
    expect(matchFile('./src/math.ts:12', index)).toEqual({ path: 'src/math.ts', line: 12 });
    expect(matchFile('math.ts:12:3', index)).toEqual({ path: 'src/math.ts', line: 12 });
    expect(matchFile('src/math.ts:4-9', index)).toEqual({ path: 'src/math.ts', line: 4 });
    expect(matchFile('src/math.ts#L7', index)).toEqual({ path: 'src/math.ts', line: 7 });
    expect(matchFile('Makefile', index)).toEqual({ path: 'Makefile' });
  });
  it('leaves everything else as text', () => {
    for (const s of ['Node.js', 'res.json', 'index.ts', 'src/gone.ts', '../math.ts', 'npm test', 'https://a.dev/src/math.ts', 'import src/math.ts', ''])
      expect(matchFile(s, index)).toBeNull();
  });
});

describe('code colours', () => {
  it('keeps every character and joins equal neighbours', () => {
    const lines = ['const a = 1;', '', '// hi'];
    const out = toTokens(lines, [[{ offset: 0, type: 'keyword.ts' }, { offset: 5, type: 'white.ts' }, { offset: 6, type: 'identifier.ts' }, { offset: 10, type: 'number.ts' }, { offset: 11, type: 'delimiter.ts' }], [], [{ offset: 0, type: 'comment.ts' }]]);
    expect(out.map((t) => t.text).join('')).toBe(lines.join('\n'));
    expect(out.map((t) => t.kind)).toEqual(['keyword', '', 'number', '', 'comment']);
    expect(tokenKind('string.escape.ts')).toBe('string');
  });
});

it('a reply that starts with --- is not front matter', () => {
  expect(parseMarkdown('---\nhello\n---\nbye', { frontMatter: false }).length).toBeGreaterThan(1);
});
