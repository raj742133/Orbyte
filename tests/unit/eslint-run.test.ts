// ESLint extension: parsing ESLint's JSON output (the project's ESLint itself is not run here).
import { describe, expect, it } from 'vitest';
import { parseEslintJson } from '../../src/main/eslint-run';

describe('parseEslintJson', () => {
  it('maps messages to problems with defaults for missing ranges', () => {
    const out = JSON.stringify([{ filePath: 'a.js', messages: [{ line: 3, column: 5, endLine: 3, endColumn: 9, severity: 2, message: "'x' is not defined.", ruleId: 'no-undef' }, { line: 1, severity: 1, message: 'Unexpected console', ruleId: null }] }]);
    expect(parseEslintJson(out)).toEqual([
      { line: 3, column: 5, endLine: 3, endColumn: 9, severity: 2, message: "'x' is not defined.", ruleId: 'no-undef' },
      { line: 1, column: 1, endLine: 1, endColumn: 2, severity: 1, message: 'Unexpected console', ruleId: null },
    ]);
  });
  it('returns nothing for output that is not ESLint JSON', () => {
    expect(parseEslintJson('Oops')).toEqual([]);
    expect(parseEslintJson('{}')).toEqual([]);
  });
});
