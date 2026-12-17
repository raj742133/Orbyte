import { describe, expect, it } from 'vitest';
import { describeIntent, needsConfirm, parseIntent } from '../../../src/renderer/src/intent';

const cur = { id: 'p1', label: 'shop' };
const parse = (s: string) => parseIntent(s, [cur], cur, []);

describe('voice agent intents', () => {
  it('starts a task only after a yes', () => {
    const i = parse('ask the agent to fix the failing tests.');
    expect(i).toEqual({ kind: 'task', projectId: 'p1', label: 'shop', text: 'fix the failing tests' });
    expect(needsConfirm(i!)).toBe(true);
    expect(describeIntent(i!)).toContain('starts a run');
    expect(parse('start a task to add dark mode')).toMatchObject({ kind: 'task', text: 'add dark mode' });
    expect(parse('tell claude to rename cart.ts')).toMatchObject({ kind: 'task', text: 'rename cart.ts' });
  });
  it('approves or rejects the waiting change, with a confirm', () => {
    expect(parse('approve the patch')).toMatchObject({ kind: 'decide', decision: 'approve' });
    expect(parse('Reject this change.')).toMatchObject({ kind: 'decide', decision: 'reject' });
    expect(needsConfirm(parse('accept the changes')!)).toBe(true);
  });
  it('reads the summary without a confirm', () => {
    for (const s of ['read the summary', 'what did the agent do', 'summarize', 'read back the last answer']) {
      expect(parse(s), s).toMatchObject({ kind: 'summary' });
    }
    expect(needsConfirm(parse('read the summary')!)).toBe(false);
  });
  it('needs an open project', () => {
    expect(parseIntent('ask the agent to x', [], null, [])).toBeNull();
    expect(parseIntent('approve the patch', [], null, [])).toBeNull();
  });
});
