// ProjectContext: everything that belongs to ONE open project (folder): workspace session, terminals, agent runner,
// live preview and proof. Phase 1 of docs/PLAN_VOICE_BROWSER_PROJECTS.md: the app creates exactly one of these, so
// behaviour is unchanged. Later phases keep a Map of them keyed by project id; nothing here may read another
// project's state, and every dependency a context needs is passed in (no module-level singletons).
import { createWorkspaceSession } from './workspace-session';
import { createTerminalManager, type TerminalManager, type TerminalManagerOptions } from './pty';
import { createTaskRunner, type TaskRunner, type TaskRunnerDeps } from './agent/tasks';
import { createPreview } from './preview';
import { createProof } from './proof';
import type { ProofHistory } from './proof-history';

type Params = {
  /** Stable id for this project (Phase 2 makes it a registry id). */
  id: string;
  redactor: TerminalManagerOptions['redactor'];
  workspace: Parameters<typeof createWorkspaceSession>;
  terminals: Pick<TerminalManagerOptions, 'sink' | 'nextId' | 'canCreate' | 'extraEnv'>;
  runner: Omit<TaskRunnerDeps, 'workspace'>;
  /** Phase 6: stored Proof Mode results; this context only reads and writes its own project id. */
  proofHistory?: ProofHistory;
  /** Native, main-process yes/no for attaching the preview to a loopback server Orbyte did not start. Default: refuse. */
  confirmOrigin?: (origin: string) => Promise<boolean>;
};

export interface ProjectContext {
  readonly id: string;
  readonly workspace: ReturnType<typeof createWorkspaceSession>;
  readonly terminals: TerminalManager;
  readonly runner: TaskRunner;
  readonly preview: ReturnType<typeof createPreview>;
  readonly proof: ReturnType<typeof createProof>;
  /** True while a shell, agent run, preview or proof still needs to be stopped. */
  readonly busy: boolean;
  /** Stops every process this project started and resolves when they are gone. */
  shutdown(): Promise<void>;
}

export function createProjectContext(p: Params): ProjectContext {
  const workspace = createWorkspaceSession(...p.workspace);
  const terminals = createTerminalManager({ redactor: p.redactor, cwd: () => workspace.root(), ...p.terminals });
  const runner = createTaskRunner({ ...p.runner, workspace: () => workspace.workspace() });
  const redact = (s: string) => p.redactor.redact(s);
  const preview = createPreview({ workspace: () => workspace.workspace(), redact, confirmOrigin: p.confirmOrigin ?? (async () => false) });
  const ph = p.proofHistory;
  const proof = createProof({
    workspace: () => workspace.workspace(),
    redact,
    history: ph ? { record: (r) => void ph.record(p.id, r), list: (n) => ph.list(p.id, n) } : undefined,
  });
  return {
    id: p.id,
    workspace,
    terminals,
    runner,
    preview,
    proof,
    get busy() {
      return Boolean(terminals.count || runner.count || preview.active || proof.active);
    },
    async shutdown() {
      await Promise.all([terminals.killAll(), runner.cancelAll(), preview.shutdown(), proof.shutdown()]);
    },
  };
}
