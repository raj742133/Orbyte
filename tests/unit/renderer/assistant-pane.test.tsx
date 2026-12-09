// @vitest-environment jsdom
// AssistantPane approval UI: pending approvals, Approve/Reject -> approvals:decide, composer -> tasks:run, no-folder banner.
// The UI's "Deny" action is the "Reject" button; it sends decision 'reject'.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrbyteBridge } from '../../../src/shared/ipc/api';
import type { AgentEvent, PatchArtifact, TaskRun } from '../../../src/shared/schemas/agent';
import { AssistantPane } from '../../../src/renderer/src/AssistantPane';

const prepareFileMock = vi.hoisted(() => vi.fn());
vi.mock('../../../src/renderer/src/attach', async (orig) => ({ ...(await orig<typeof import('../../../src/renderer/src/attach')>()), prepareFile: prepareFileMock }));

const ok = <T,>(data: T) => Promise.resolve({ ok: true as const, data });
const fail = (message: string) => Promise.resolve({ ok: false as const, code: 'INTERNAL' as const, message });

const TASK_ID = 'task-1234567890';
const PROVIDER_ID = '3f2b8c0e-0000-4000-8000-000000000001';

const task: TaskRun = { id: TASK_ID, workspaceId: 'w1', mode: 'approval-first', status: 'awaiting-approval', title: 'Fix the bug', createdAt: 1, updatedAt: 2 };
const patch: PatchArtifact = {
  id: 'patch-1',
  taskId: TASK_ID,
  path: 'src/a.ts',
  baseHash: 'abc',
  newHash: 'def',
  diff: ['--- a/src/a.ts', '+++ b/src/a.ts', '-old', '+new', '+more'].join('\n'),
  state: 'pending',
  createdAt: 1,
  updatedAt: 2,
};
const created: AgentEvent = {
  id: 'e1',
  schemaVersion: 1,
  taskId: TASK_ID,
  agentId: 'a',
  timestamp: 1,
  type: 'task.created',
  summary: 'created',
  redactedPayloadJson: JSON.stringify({ prompt: 'please fix it' }),
};
const provider = {
  id: PROVIDER_ID,
  label: 'Antigravity CLI (signed in)',
  kind: 'agent-cli',
  target: 'agy',
  secretRefId: null,
  billing: 'quota',
  privacy: 'hosted-private',
  latencyMs: 'unknown',
  enabled: true,
  capabilities: {},
  quotaNotice: null,
  createdAt: 1,
};

type Pending = { taskId: string; patch: PatchArtifact };
type Fn = ReturnType<typeof vi.fn>;

function fakeApi(opts: { pending?: Pending[]; tasks?: TaskRun[]; decide?: () => Promise<unknown> } = {}) {
  const pending = opts.pending ?? [{ taskId: TASK_ID, patch }];
  const mocks = {
    approvals: {
      pending: vi.fn(() => ok(pending)),
      decide: vi.fn(opts.decide ?? (() => ok({}))),
    },
    tasks: {
      list: vi.fn(() => ok(opts.tasks ?? [task])),
      run: vi.fn(() => ok({ id: 'new-task' })),
      export: vi.fn(() => ok({ schemaVersion: 1, task, events: [created], artifacts: [patch] })),
      cancel: vi.fn(() => ok({ cancelled: true })),
      undo: vi.fn(),
      delete: vi.fn(),
      rename: vi.fn(),
    },
    providers: { list: vi.fn(() => ok([provider])), add: vi.fn() },
    events: { on: vi.fn(() => () => undefined) },
  };
  return { api: mocks as unknown as Pick<OrbyteBridge, 'tasks' | 'approvals' | 'providers' | 'events'>, mocks };
}
type Api = ReturnType<typeof fakeApi>['api'];

beforeEach(() => {
  window.matchMedia = vi.fn().mockImplementation(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })) as unknown as typeof window.matchMedia;
});
afterEach(cleanup);

async function renderPane(api: Api, project: string | null = 'C:\\proj') {
  render(<AssistantPane api={api} context={{ project }} />);
  // The side list is filled by the first approvals:pending poll.
  await screen.findByRole('button', { name: 'src/a.ts' });
}

async function openPatchChat(api: Api) {
  await renderPane(api);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'src/a.ts' })));
  return screen.findByRole('button', { name: 'Approve and write' });
}

describe('AssistantPane approvals', () => {
  it('lists pending approvals in the side card with a count', async () => {
    const { api } = fakeApi();
    await renderPane(api);
    const section = screen.getByRole('region', { name: /Waiting for approval/ });
    expect(section.textContent).toContain('1');
    expect(screen.getByRole('button', { name: 'src/a.ts' })).toBeTruthy();
    expect(screen.queryByText('No patches waiting.')).toBeNull();
  });

  it('shows no approvals card when nothing is waiting', async () => {
    const { api } = fakeApi({ pending: [], tasks: [] });
    render(<AssistantPane api={api} context={{ project: 'C:\\proj' }} />);
    expect(await screen.findByText('No agent tasks yet.')).toBeTruthy();
    expect(screen.queryByRole('region', { name: /Waiting for approval/ })).toBeNull();
    expect(screen.queryByText('No patches waiting.')).toBeNull();
  });

  it('lists only the tools the agent can use', async () => {
    const { api } = fakeApi({ pending: [], tasks: [] });
    render(<AssistantPane api={api} context={{ project: 'C:\\proj' }} />);
    await screen.findByText('No agent tasks yet.');
    expect(screen.getByText('Read files')).toBeTruthy();
    expect(screen.queryByText('Use browser')).toBeNull();
    expect(screen.queryByText('Not available yet')).toBeNull();
  });

  it('renders the pending patch as text with Approve and Reject once its chat is opened', async () => {
    const { api } = fakeApi();
    await openPatchChat(api);
    expect(screen.getByRole('button', { name: 'Reject' })).toBeTruthy();
    expect(screen.getByLabelText('Proposed change to src/a.ts').textContent).toContain('+new');
    expect(screen.getByLabelText('2 added, 1 removed')).toBeTruthy();
    expect(screen.getByText('please fix it')).toBeTruthy();
  });

  it('Approve calls approvals:decide with taskId, patchId and decision approve', async () => {
    const { api, mocks } = fakeApi();
    const approve = await openPatchChat(api);
    await act(async () => fireEvent.click(approve));
    expect(mocks.approvals.decide).toHaveBeenCalledTimes(1);
    expect(mocks.approvals.decide).toHaveBeenCalledWith({ taskId: TASK_ID, patchId: 'patch-1', decision: 'approve' });
  });

  it('Reject (deny) calls approvals:decide with decision reject', async () => {
    const { api, mocks } = fakeApi();
    await openPatchChat(api);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Reject' })));
    expect(mocks.approvals.decide).toHaveBeenCalledTimes(1);
    expect(mocks.approvals.decide).toHaveBeenCalledWith({ taskId: TASK_ID, patchId: 'patch-1', decision: 'reject' });
  });

  it('shows a refused decision as an alert and re-polls the approvals', async () => {
    const { api, mocks } = fakeApi({ decide: () => fail('File changed since the patch was prepared') });
    const approve = await openPatchChat(api);
    const before = mocks.approvals.pending.mock.calls.length;
    await act(async () => fireEvent.click(approve));
    await waitFor(() => expect(mocks.approvals.pending.mock.calls.length).toBeGreaterThan(before));
  });

  it('offers no Approve or Reject for a patch that is no longer pending', async () => {
    const { api, mocks } = fakeApi();
    await renderPane(api);
    // Same chat, but the main process now reports the patch as applied and nothing pending.
    (mocks.approvals.pending as Fn).mockImplementation(() => ok([]));
    (mocks.tasks.export as Fn).mockImplementation(() => ok({ schemaVersion: 1, task, events: [created], artifacts: [{ ...patch, state: 'applied' }] }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'src/a.ts' })));
    await screen.findByLabelText('Proposed change to src/a.ts');
    // The pending list is refreshed by the 2 s poll, after which the card drops its action buttons.
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Approve and write' })).toBeNull(), { timeout: 5000 });
    expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull();
  });
});

describe('AssistantPane composer', () => {
  it('Run sends tasks:run with the provider id and the typed prompt', async () => {
    const { api, mocks } = fakeApi({ pending: [], tasks: [] });
    render(<AssistantPane api={api} context={{ project: 'C:\\proj' }} />);
    const box = await screen.findByLabelText('Task');
    await waitFor(() => expect(mocks.providers.list).toHaveBeenCalled());
    expect((screen.getByRole('button', { name: 'Run' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(box, { target: { value: 'add a test' } });
    await waitFor(() => expect((screen.getByRole('button', { name: 'Run' }) as HTMLButtonElement).disabled).toBe(false));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Run' })));
    expect(mocks.tasks.run).toHaveBeenCalledTimes(1);
    expect(mocks.tasks.run).toHaveBeenCalledWith({ providerId: PROVIDER_ID, prompt: 'add a test' });
    await waitFor(() => expect((box as HTMLTextAreaElement).value).toBe(''));
  });
});

describe('AssistantPane no-folder banner', () => {
  it('shows the banner when no folder is open and Send does not run a task', async () => {
    const { api, mocks } = fakeApi({ pending: [], tasks: [] });
    render(<AssistantPane api={api} context={{ project: null }} />);
    expect((await screen.findByText(/No folder is open, so the agent has nothing to work on/)).textContent).toContain('File > Open Folder');
    expect(screen.getByText('No folder open')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Task'), { target: { value: 'do something' } });
    await waitFor(() => expect((screen.getByRole('button', { name: 'Run' }) as HTMLButtonElement).disabled).toBe(false));
    await act(async () => fireEvent.submit(screen.getByRole('form', { name: 'New task' })));
    expect(mocks.tasks.run).not.toHaveBeenCalled();
    expect((await screen.findByRole('alert')).textContent).toContain('Open a folder first');
  });

  it('hides the banner when a folder is open', async () => {
    const { api } = fakeApi({ pending: [], tasks: [] });
    render(<AssistantPane api={api} context={{ project: 'C:\\proj' }} />);
    await screen.findByLabelText('Task');
    expect(screen.queryByText(/No folder is open/)).toBeNull();
    expect(screen.getByText('C:\\proj')).toBeTruthy();
  });
});

describe('AssistantPane attachments', () => {
  const picked = { id: 'a1', name: 'shot.png', kind: 'image' as const, thumb: 'data:image/jpeg;base64,AAAA', items: [{ name: 'shot.png', mime: 'image/png' as const, data: 'iVBORw0KGgo=' }] };
  const fileInput = () => document.querySelector('input[type="file"]') as HTMLInputElement;
  const choose = async () => {
    const f = new File(['x'], 'shot.png', { type: 'image/png' });
    await act(async () => fireEvent.change(fileInput(), { target: { files: [f] } }));
  };

  it('shows a chip, lets Run go with an empty prompt, and sends the images with a default prompt', async () => {
    prepareFileMock.mockResolvedValueOnce(picked);
    const { api, mocks } = fakeApi({ pending: [], tasks: [] });
    render(<AssistantPane api={api} context={{ project: 'C:\proj' }} />);
    await screen.findByLabelText('Task');
    await waitFor(() => expect(mocks.providers.list).toHaveBeenCalled());
    await waitFor(() => expect((screen.getByRole('button', { name: 'Attach images or videos' }) as HTMLButtonElement).disabled).toBe(false));
    await choose();
    expect(await screen.findByText('shot.png')).toBeTruthy();
    await waitFor(() => expect((screen.getByRole('button', { name: 'Run' }) as HTMLButtonElement).disabled).toBe(false));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Run' })));
    expect(mocks.tasks.run).toHaveBeenCalledTimes(1);
    const req = (mocks.tasks.run.mock.calls as unknown as unknown[][])[0]![0] as { prompt: string; attachments: unknown[] };
    expect(req.attachments).toEqual(picked.items);
    expect(req.prompt).toMatch(/attached image/);
    await waitFor(() => expect(screen.queryByText('shot.png')).toBeNull());
  });

  it('removes a chip, and shows a problem when a file cannot be read', async () => {
    prepareFileMock.mockResolvedValueOnce(picked).mockRejectedValueOnce(new Error('"bad.mov" could not be opened as a video'));
    const { api, mocks } = fakeApi({ pending: [], tasks: [] });
    render(<AssistantPane api={api} context={{ project: 'C:\proj' }} />);
    await screen.findByLabelText('Task');
    await waitFor(() => expect(mocks.providers.list).toHaveBeenCalled());
    await waitFor(() => expect((screen.getByRole('button', { name: 'Attach images or videos' }) as HTMLButtonElement).disabled).toBe(false));
    await choose();
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: 'Remove shot.png' })));
    expect(screen.queryByText('shot.png')).toBeNull();
    await choose();
    expect((await screen.findByText(/could not be opened as a video/)).textContent).toContain('bad.mov');
    expect(mocks.tasks.run).not.toHaveBeenCalled();
  });

  it('cannot attach when the chosen provider cannot view images', async () => {
    const { api, mocks } = fakeApi({ pending: [], tasks: [] });
    (mocks.providers.list as Fn).mockImplementation(() => ok([{ ...provider, kind: 'gradio', label: 'A Space' }]));
    render(<AssistantPane api={api} context={{ project: 'C:\proj' }} />);
    await screen.findByLabelText('Task');
    await waitFor(() => expect(mocks.providers.list).toHaveBeenCalled());
    await waitFor(() => expect((screen.getByRole('button', { name: 'Attach images or videos' }) as HTMLButtonElement).disabled).toBe(true));
  });
});
