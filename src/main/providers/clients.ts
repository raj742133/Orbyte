// Provider -> ModelClient. Only the Antigravity CLI adapter can run tasks today; other kinds fail clearly.
import { AppError } from '../errors';
import type { ModelClient } from '../agent/runtime';
import { parseAgentCliTarget, parseClaudeCodeTarget, type Provider } from '../../shared/schemas/providers';
import { createClaudeCodeClient } from './claude-code';
import { createAgentCliClient, type AgentCliDeps, type RunReport } from './agent-cli';

export interface ClientDeps {
  /** Decrypts a stored secret (main process only). */
  reveal: (secretRefId: string) => Promise<string>;
  cwd: string;
  onRun: (r: RunReport) => void;
  onStep?: AgentCliDeps['onStep'];
  /** Antigravity's `[[open:...]]` markers (unvalidated; main checks them). Claude Code uses the open_file MCP tool instead. */
  onOpenFile?: AgentCliDeps['onOpenFile'];
  /** Antigravity's `[[point:id]]` markers (id validated against the registry). Claude Code uses the point_at MCP tool. */
  onPointAt?: AgentCliDeps['onPointAt'];
  /** Tests inject a fake CLI. */
  resolve?: AgentCliDeps['resolve'];
  /** Test-only extra env names; see AgentCliDeps.passEnv. */
  passEnv?: AgentCliDeps['passEnv'];
  /** Loopback MCP config exposing this project's preview tools to the Claude CLI. */
  mcpConfig?: () => Promise<string | null>;
  testTools?: (taskId: string | undefined) => Record<string, unknown> | null;
  /** One-shot text job: the Claude CLI runs with no tools and no saved session. */
  isolated?: boolean;
  /** Per-run overrides from the Assistant composer. */
  model?: string;
  effort?: string;
  /** Saved attachment directories the agent may read. */
  addDirs?: readonly string[];
  /** Lean chat turns (app setting): fewer built-in tools, no installed skills for propose-mode turns. */
  lean?: boolean;
  /** Claude Code only: a fork's first turn resumes the parent's session (--resume --fork-session). Ignored for Antigravity. */
  resume?: { sessionId: string; fallback: readonly string[] };
}

export async function modelClientFor(p: Provider, deps: ClientDeps): Promise<ModelClient> {
  if (p.kind === 'claude-code') {
    const c = parseClaudeCodeTarget(p.target);
    if (!c.ok) throw new AppError('PROVIDER_FAILED', 'The stored provider target is invalid');
    return createClaudeCodeClient({ target: deps.model ? { ...c.value, model: deps.model } : c.value, effort: deps.effort, addDirs: deps.addDirs, cwd: deps.cwd, onRun: deps.onRun, onStep: deps.onStep, resolve: deps.resolve, passEnv: deps.passEnv, mcpConfig: deps.mcpConfig, testTools: deps.testTools, isolated: deps.isolated, lean: deps.lean, ...(deps.resume ? { resume: deps.resume } : {}) });
  }
  if (p.kind !== 'agent-cli') throw new AppError('PROVIDER_FAILED', `Tasks cannot run with a ${p.kind} provider yet`);
  const t = parseAgentCliTarget(p.target);
  if (!t.ok) throw new AppError('PROVIDER_FAILED', 'The stored provider target is invalid');
  // The key is read once per task and lives only in this closure and the child's environment.
  const key = t.value.mode === 'api-key' && p.secretRefId ? await deps.reveal(p.secretRefId) : undefined;
  return createAgentCliClient({ target: deps.model ? { ...t.value, model: deps.model } : t.value, effort: deps.effort, addDirs: deps.addDirs, apiKey: () => key, cwd: deps.cwd, onRun: deps.onRun, onStep: deps.onStep, onOpenFile: deps.onOpenFile, onPointAt: deps.onPointAt, resolve: deps.resolve, passEnv: deps.passEnv, lean: deps.lean });
}
