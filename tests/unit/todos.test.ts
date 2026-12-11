import { describe, expect, it } from 'vitest';
import { addTodo, parseTodos, parseVoiceCommand, removeTodo, renderTodos, serializeTodos, setDone } from '../../src/renderer/src/todos';

const list = parseTodos('# To-do\n\n- [ ] Buy milk\n- [x] Email Sam\n- [ ] Fix the login bug\n- [ ] Write release notes\n');

describe('TODO.md', () => {
  it('parses checklist lines and ignores everything else', () => {
    expect(list.map((t) => [t.title, t.done])).toEqual([['Buy milk', false], ['Email Sam', true], ['Fix the login bug', false], ['Write release notes', false]]);
    expect(parseTodos('just prose\r\n* [X] Star bullet')).toHaveLength(1);
  });
  it('round-trips and edits immutably', () => {
    expect(parseTodos(serializeTodos(list))).toEqual(list);
    const next = addTodo(list, '  Call   mom ');
    expect(next.at(-1)).toMatchObject({ title: 'Call mom', done: false, id: 't4' });
    expect(list).toHaveLength(4);
    expect(setDone(list, 0, true)[0]!.done).toBe(true);
    expect(removeTodo(list, 0).map((t) => t.id)).toEqual(['t0', 't1', 't2']);
    expect(addTodo(list, '   ')).toBe(list);
  });
});

describe('parseVoiceCommand', () => {
  it('adds', () => {
    expect(parseVoiceCommand('Add buy oat milk.', list)).toEqual({ kind: 'add', title: 'Buy oat milk' });
    expect(parseVoiceCommand('add a task to call the bank', list)).toEqual({ kind: 'add', title: 'Call the bank' });
    expect(parseVoiceCommand('remember to water plants', list)).toEqual({ kind: 'add', title: 'Water plants' });
  });
  it('finishes by ordinal, number, or words', () => {
    expect(parseVoiceCommand('finish the first one', list)).toEqual({ kind: 'done', index: 0 }); // first OPEN item
    expect(parseVoiceCommand('mark the second one as done', list)).toEqual({ kind: 'done', index: 2 }); // second open item
    expect(parseVoiceCommand('mark login bug as done', list)).toEqual({ kind: 'done', index: 2 });
    expect(parseVoiceCommand('complete release notes', list)).toEqual({ kind: 'done', index: 3 });
    expect(parseVoiceCommand('the milk is done', list)).toEqual({ kind: 'done', index: 0 });
  });
  it('deletes and reopens', () => {
    expect(parseVoiceCommand('delete the last one', list)).toEqual({ kind: 'delete', index: 3 });
    expect(parseVoiceCommand('remove buy milk', list)).toEqual({ kind: 'delete', index: 0 });
    expect(parseVoiceCommand('reopen email sam', list)).toEqual({ kind: 'undone', index: 1 });
    expect(parseVoiceCommand('delete number 2', list)).toEqual({ kind: 'delete', index: 1 });
  });
  it('clears done items', () => {
    expect(parseVoiceCommand('clear completed tasks', list)).toEqual({ kind: 'clear-done' });
    expect(parseVoiceCommand('hide done', list)).toEqual({ kind: 'clear-done' });
  });
  it('reports a miss instead of guessing, and ignores non-commands', () => {
    expect(parseVoiceCommand('finish the spaceship', list)).toEqual({ kind: 'miss', verb: 'done', target: 'the spaceship' });
    expect(parseVoiceCommand('finish the tenth one', list)).toMatchObject({ kind: 'miss' });
    expect(parseVoiceCommand('what a nice day', list)).toBeNull();
    expect(parseVoiceCommand('', list)).toBeNull();
  });
});

describe('renderTodos', () => {
  const doc = '# Plan\n\nIntro text\n\n- [ ] one\nnote between\n- [x] two\n\nFooter\n';
  it('keeps prose and rewrites checklist lines in place', () => {
    const t = parseTodos(doc);
    expect(renderTodos(doc, setDone(t, 0, true))).toBe('# Plan\n\nIntro text\n\n- [x] one\nnote between\n- [x] two\n\nFooter\n');
    expect(renderTodos(doc, removeTodo(t, 0))).toBe('# Plan\n\nIntro text\n\n- [ ] two\nnote between\n\nFooter\n'.replace('- [ ] two', '- [x] two'));
    expect(renderTodos(doc, addTodo(t, 'three'))).toBe('# Plan\n\nIntro text\n\n- [ ] one\nnote between\n- [x] two\n- [ ] three\n\nFooter\n');
  });
  it('starts a file when there is none, and appends after prose-only files', () => {
    expect(renderTodos('', addTodo([], 'a'))).toBe('# To-do\n\n- [ ] a\n');
    expect(renderTodos('Just notes', addTodo([], 'a'))).toBe('Just notes\n\n- [ ] a\n');
  });
});
