import { describe, expect, it } from 'vitest';
import { describeIntent, matchProject, parseIntent } from '../../src/renderer/src/intent';
import { lineItems } from '../../src/renderer/src/status-line';
import { lineRef } from '../../src/renderer/src/intent';

const P = [{ id: 'a', label: 'acme-api' }, { id: 'b', label: 'billing-service' }, { id: 'd', label: 'docs-site' }];
const D = ['bento', 'orbyte'];

describe('parseIntent', () => {
  it('understands the Drift-style phrases', () => {
    expect(parseIntent('open docs', P, null, D)).toEqual({ kind: 'project', projectId: 'd', label: 'docs-site' });
    expect(parseIntent('new session in billing', P, null, D)).toEqual({ kind: 'new-chat', projectId: 'b', label: 'billing-service' });
    expect(parseIntent('send fix the tests to acme', P, null, D)).toEqual({ kind: 'type', projectId: 'a', label: 'acme-api', text: 'fix the tests' });
    expect(parseIntent('send hello', P, P[0]!, D)).toMatchObject({ kind: 'type', projectId: 'a', text: 'hello' });
    expect(parseIntent('go to board', P, null, D)).toEqual({ kind: 'panel', panel: 'Board' });
    expect(parseIntent('go to draw', P, null, D)).toEqual({ kind: 'panel', panel: 'Board' }); // the old name still works
    expect(parseIntent('switch to agent', P, null, D)).toEqual({ kind: 'layout', layout: 'chat' });
    expect(parseIntent('switch to chat', P, null, D)).toEqual({ kind: 'layout', layout: 'chat' }); // stored value and old name
    expect(describeIntent({ kind: 'layout', layout: 'chat' })).toBe('Switch to the Agent layout');
    expect(parseIntent('design bento', P, null, D)).toEqual({ kind: 'design', design: 'bento' });
  });
  it('understands to-dos the way the on-device speech model writes them', () => {
    const cur = P[0]!;
    const todo = (text: string) => ({ kind: 'todo', projectId: 'a', label: 'acme-api', text });
    expect(parseIntent('add to-do buy milk', P, cur, D)).toEqual(todo('buy milk'));
    expect(parseIntent('Add to do buy milk.', P, cur, D)).toEqual(todo('buy milk')); // real Parakeet output: "to do", final period
    expect(parseIntent('Add todo buy milk', P, cur, D)).toEqual(todo('buy milk'));
    expect(parseIntent('Add buy milk to my to-do.', P, cur, D)).toEqual(todo('buy milk')); // real Parakeet output
    expect(parseIntent("add buy milk to my to-do's", P, cur, D)).toEqual(todo('buy milk'));
    expect(parseIntent('put buy milk on the to do list', P, cur, D)).toEqual(todo('buy milk'));
    expect(parseIntent('add buy milk to my tasks', P, cur, D)).toEqual(todo('buy milk'));
    expect(parseIntent('add buy milk to my to-dos', P, null, D)).toBeNull(); // no project open
    expect(parseIntent('add buy milk to my notion to-dos', P, cur, D)).toMatchObject({ kind: 'notion', text: 'buy milk' }); // Notion still wins
  });
  it('refuses unclear input instead of guessing', () => {
    expect(parseIntent('open s', P, null, D)).toBeNull(); // 'billing-service' and 'docs-site' both contain s
    expect(parseIntent('design neon', P, null, D)).toBeNull();
    expect(parseIntent('design warp', P, null, D)).toBeNull(); // removed designs are not offered
    expect(parseIntent('delete everything', P, null, D)).toBeNull();
    expect(matchProject('', P)).toBeNull();
  });
  it('describes the plan; send never claims to send', () => {
    expect(describeIntent({ kind: 'type', projectId: 'a', label: 'acme-api', text: 'x' })).toContain('not sent');
  });
});

describe('lineRef', () => {
  it('formats file and line references', () => {
    expect(lineRef('src/a.ts', 12, 20)).toBe('@src/a.ts#L12-20');
    expect(lineRef('src\\a.ts', 3, 3)).toBe('@src/a.ts#L3');
  });
});

describe('lineItems', () => {
  const t = (id: string, status: string, updatedAt = 1000) => ({ id, workspaceId: 'w', mode: 'approval-first', status, title: id, createdAt: 0, updatedAt }) as never;
  it('lists working, waiting and unseen finished chats, needs-you first', () => {
    const items = lineItems({ a: [t('run', 'running'), t('wait', 'awaiting-approval'), t('done', 'completed'), t('seen', 'completed'), t('old', 'cancelled')] }, () => 'acme', { seen: 2000 }, 5000);
    expect(items.map((i) => [i.taskId, i.state])).toEqual([['wait', 'waiting'], ['done', 'done'], ['run', 'working']]);
  });
  it('drops finished chats after a day', () => {
    expect(lineItems({ a: [t('done', 'completed', 0)] }, () => 'x', {}, 90_000_000)).toEqual([]);
  });
});
