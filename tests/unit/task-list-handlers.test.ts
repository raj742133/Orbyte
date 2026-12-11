import { describe, expect, it } from 'vitest';
import { taskListHandlers } from '../../src/main/agent/handlers';
import { workspaceKey } from '../../src/main/agent/workspace-key';
import type { Recorder } from '../../src/main/agent/recorder';
import type { Workspace } from '../../src/main/workspace';

const task = (id: string, root: string) => ({ id, workspaceId: workspaceKey(root), mode: 'approval-first', status: 'completed', createdAt: 1, updatedAt: 2 });
const recorder = (rows: unknown[]) => ({ listTasks: () => rows }) as unknown as Recorder;
const ws = (root: string) => ({ root }) as unknown as Workspace;

describe('tasks:list scoping', () => {
  const rows = [task('a', 'C:\\proj\\one'), task('b', 'C:\\proj\\two'), task('c', 'C:\\proj\\one')];

  it('returns only the chats of the project folder', () => {
    const h = taskListHandlers(recorder(rows), () => ws('C:\\proj\\one'));
    expect((h['tasks:list'](undefined) as { id: string }[]).map((t) => t.id)).toEqual(['a', 'c']);
  });

  it('ignores the case of the folder path, like the run key does', () => {
    const h = taskListHandlers(recorder(rows), () => ws('c:\\PROJ\\two'));
    expect((h['tasks:list'](undefined) as { id: string }[]).map((t) => t.id)).toEqual(['b']);
  });

  it('returns no chats when no folder is open', () => {
    const h = taskListHandlers(recorder(rows), () => null);
    expect(h['tasks:list'](undefined)).toEqual([]);
  });
});

describe('tasks:search and tasks:fork', () => {
  const root = 'C:\proj\one';
  const ev = (type: string, payload: unknown) => ({ type, summary: type, redactedPayloadJson: JSON.stringify(payload) });
  const make = () => {
    const tasks = [{ ...task('a', root), title: 'Fix login' }, task('z', 'C:\other')];
    const events: Record<string, ReturnType<typeof ev>[]> = {
      a: [ev('task.created', { prompt: 'The login button is broken' }), ev('model.response', { message: 'Fixed the handler in auth.ts' }), ev('tool.call', { x: 1 })],
      z: [ev('task.created', { prompt: 'login in another folder' })],
    };
    const appended: { id: string; type: string; payload: unknown }[] = [];
    const rec = {
      listTasks: () => tasks,
      events: (id: string) => events[id] ?? [],
      createTask: (i: { workspaceId: string; prompt?: string }) => ({ ...task('f', root), workspaceId: i.workspaceId, prompt: i.prompt }),
      append: (id: string, e: { type: string; payload: unknown }) => appended.push({ id, ...e }),
      renameTask: (id: string, title: string) => ({ id, title }),
      setStatus: (id: string, status: string) => ({ ...task(id, root), status }),
    } as unknown as Recorder;
    return { h: taskListHandlers(rec, () => ws(root)), appended };
  };

  it('finds message text only in this folder, with a snippet', async () => {
    const { h } = make();
    const hits = (await h['tasks:search']({ query: 'handler' })) as { taskId: string; snippet: string }[];
    expect(hits).toEqual([{ taskId: 'a', snippet: 'Fixed the handler in auth.ts' }]);
    expect(((await h['tasks:search']({ query: 'login' })) as unknown[]).length).toBe(1);
  });

  it('forks only the conversation turns into a new completed chat', async () => {
    const { h, appended } = make();
    const r = (await h['tasks:fork']({ taskId: 'a' })) as { status: string };
    expect(r.status).toBe('completed');
    expect(appended).toEqual([
      { id: 'f', type: 'model.response', summary: 'model.response', payload: { message: 'Fixed the handler in auth.ts' } },
      { id: 'f', type: 'fork.created', summary: 'Forked', payload: { fromTaskId: 'a', upToEventId: null, messages: 2, nativeSession: null, side: false } },
    ]);
  });

  it('refuses a cut point that is not a message of the chat', () => {
    const { h } = make();
    expect(() => h['tasks:fork']({ taskId: 'a', upToEventId: 'nope' })).toThrow(/not in this chat/);
  });

  it('refuses to fork a chat from another folder', () => {
    const { h } = make();
    expect(() => h['tasks:fork']({ taskId: 'z' })).toThrow(/not in this folder/);
  });
});
