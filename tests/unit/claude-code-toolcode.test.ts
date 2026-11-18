import { describe, expect, it } from 'vitest';
import { toolCode } from '../../src/main/providers/claude-code';

describe('toolCode', () => {
  it('returns written content, edits and commands, capped', () => {
    expect(toolCode({ name: 'Write', input: { file_path: 'a.ts', content: 'let a = 1;\nlet b = 2;' } })).toBe('let a = 1;\nlet b = 2;');
    expect(toolCode({ name: 'Edit', input: { new_string: 'x' } })).toBe('x');
    expect(toolCode({ name: 'Bash', input: { command: 'ls' } })).toBe('ls');
    expect(toolCode({ name: 'Read', input: { file_path: 'a' } })).toBeUndefined();
    expect(toolCode({ name: 'Write', input: { content: 'y'.repeat(5000) } })?.length).toBeLessThan(2010);
  });
});
