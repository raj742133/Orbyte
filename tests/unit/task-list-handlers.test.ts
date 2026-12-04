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
