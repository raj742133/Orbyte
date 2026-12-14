// Pure parts of the editor extensions: tag matching (Auto Rename Tag), typed-path folders (Path IntelliSense),
// the Tailwind class list, and the extension catalog defaults.
import { describe, expect, it } from 'vitest';
import { matchingTag, resolveTypedDir, tailwindClasses, REACT_SNIPPETS } from '../../src/renderer/src/editor-ext-data';
import { EXTENSIONS, EXTENSION_IDS, isExtensionOn } from '../../src/shared/extensions';

describe('matchingTag', () => {
  const text = '<div className="a"><span>x</span><div>inner</div></div>';
  it('pairs an opening tag with its closing tag across nesting', () => {
    const open = text.indexOf('div') + 1;
    const pair = matchingTag(text, open)!;
    expect(text.slice(...pair[0])).toBe('div');
    expect(pair[1][0]).toBe(text.lastIndexOf('div'));
  });
  it('pairs a closing tag back to its opening tag', () => {
    const pair = matchingTag(text, text.indexOf('/span') + 2)!;
    expect(pair[0][0]).toBe(text.indexOf('span'));
  });
  it('ignores self-closing tags and text outside tags', () => {
    expect(matchingTag('<br/><img src="x" />', 2)).toBeNull();
    expect(matchingTag('<p>hello</p>', 5)).toBeNull();
  });
  it('handles JSX attributes with braces and arrows', () => {
    const jsx = '<Button onClick={() => go(1)}>Go</Button>';
    const pair = matchingTag(jsx, 2)!;
    expect(jsx.slice(...pair[1])).toBe('Button');
  });
});

describe('resolveTypedDir', () => {
  it('resolves relative and rooted paths and refuses to leave the workspace', () => {
    expect(resolveTypedDir('src/app/main.ts', './comp')).toBe('src/app');
    expect(resolveTypedDir('src/app/main.ts', '../lib/')).toBe('src/lib');
    expect(resolveTypedDir('src/app/main.ts', '/public/')).toBe('public');
    expect(resolveTypedDir('main.ts', '../x')).toBeNull();
  });
});

describe('catalog and data', () => {
  it('has one entry per id, and defaults apply until changed', () => {
    expect(EXTENSIONS.map((e) => e.id).sort()).toEqual([...EXTENSION_IDS].sort());
    expect(isExtensionOn({}, 'prettier')).toBe(true);
    expect(isExtensionOn({ prettier: false }, 'prettier')).toBe(false);
    expect(isExtensionOn({}, 'docker')).toBe(false);
  });
  it('builds Tailwind classes with colour swatches and has unique React snippet prefixes', () => {
    const tw = tailwindClasses();
    expect(tw.find((c) => c.label === 'bg-blue-500')?.color).toBe('#3b82f6');
    expect(tw.some((c) => c.label === 'px-4')).toBe(true);
    const prefixes = REACT_SNIPPETS.map((s) => s.prefix);
    expect(new Set(prefixes).size).toBe(prefixes.length);
  });
});
