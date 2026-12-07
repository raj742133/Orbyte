import { describe, expect, it } from 'vitest';
import { findPaths } from '../../src/renderer/src/term-links';

describe('findPaths', () => {
  it('finds a relative path with line and column', () => {
    expect(findPaths('error in src/main/index.ts:42:7 here')).toEqual([{ start: 9, end: 31, path: 'src/main/index.ts', line: 42 }]);
  });
  it('finds tsc-style (line,col) and bare known files', () => {
    expect(findPaths('src/a.tsx(4,2): error')[0]).toMatchObject({ path: 'src/a.tsx', line: 4 });
    expect(findPaths('modified: package.json')[0]).toMatchObject({ path: 'package.json' });
  });
  it('finds Windows absolute paths', () => {
    expect(findPaths('at C:\\work\\app\\b.ts:3')[0]).toMatchObject({ path: 'C:\\work\\app\\b.ts', line: 3 });
  });
  it('ignores URLs, versions and plain words', () => {
    expect(findPaths('see https://example.com/a/b.html')).toEqual([]);
    expect(findPaths('node v22.1.0 and hello.world')).toEqual([]);
  });
});
