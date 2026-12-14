// Prettier extension: parser choice and config reading (data only; JS configs are never run).
import { describe, expect, it } from 'vitest';
import { parsePrettierConfig, parserFor } from '../../src/renderer/src/prettier-config';
import { format } from 'prettier/standalone';
import * as babel from 'prettier/plugins/babel';
import * as estree from 'prettier/plugins/estree';

describe('prettier config', () => {
  it('picks a parser by extension', () => {
    expect(parserFor('src/a.tsx')).toBe('typescript');
    expect(parserFor('a.JS')).toBe('babel');
    expect(parserFor('notes.md')).toBe('markdown');
    expect(parserFor('main.py')).toBeNull();
  });
  it('reads JSON, YAML and package.json configs and drops unknown keys', () => {
    expect(parsePrettierConfig('{"singleQuote": true, "plugins": ["x"], "tabWidth": 4}')).toEqual({ singleQuote: true, tabWidth: 4 });
    expect(parsePrettierConfig('semi: false\nprintWidth: 100\ntrailingComma: "all"')).toEqual({ semi: false, printWidth: 100, trailingComma: 'all' });
    expect(parsePrettierConfig('{"name":"x","prettier":{"useTabs":true}}', true)).toEqual({ useTabs: true });
    expect(parsePrettierConfig('[1,2]')).toEqual({});
  });
  it('formats with the browser build and the options', async () => {
    const out = await format('const a = {b:1}', { parser: 'babel', plugins: [babel, estree], ...parsePrettierConfig('{"semi":false}') });
    expect(out).toBe('const a = { b: 1 }\n');
  });
});
