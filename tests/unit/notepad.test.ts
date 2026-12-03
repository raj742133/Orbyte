// Pure notepad helpers: where dictated words land in a note, and the spacing around them.
import { describe, expect, it } from 'vitest';
import { MAX_NOTE, NOTES_PATH, appendLine, splice } from '../../src/renderer/src/notepad';

describe('splice', () => {
  it('appends to an empty note without stray spaces', () => {
    expect(splice('', '', 'hello world')).toEqual({ text: 'hello world', caret: 11 });
  });
  it('adds one space after text that does not end in whitespace', () => {
    expect(splice('Buy milk.', '', 'and eggs')).toEqual({ text: 'Buy milk. and eggs', caret: 18 });
  });
  it('does not double a space or a newline that is already there', () => {
    expect(splice('Todo:\n', '', 'call Sam').text).toBe('Todo:\ncall Sam');
    expect(splice('a ', '', 'b').text).toBe('a b');
  });
  it('inserts in the middle with spacing on both sides and the caret at the end of the spoken words', () => {
    const r = splice('Start', 'end', 'middle');
    expect(r.text).toBe('Start middle end');
    expect(r.text.slice(0, r.caret)).toBe('Start middle');
  });
  it('keeps text after the caret when nothing was spoken yet', () => {
    expect(splice('ab', 'cd', '')).toEqual({ text: 'abcd', caret: 2 });
  });
  it('never exceeds the size limit', () => {
    expect(splice('x'.repeat(MAX_NOTE), '', 'more').text.length).toBe(MAX_NOTE);
  });
});

describe('notes file and appendLine', () => {
  it('lives at the project root', () => expect(NOTES_PATH).toBe('NOTES.md'));
  it('adds a line with a single trailing newline', () => {
    expect(appendLine('', '- one')).toBe('- one\n');
    expect(appendLine('- one\n\n', '- two')).toBe('- one\n- two\n');
  });
});
