// Provider -> ModelClient. Only the Antigravity CLI adapter can run tasks today; other kinds fail clearly.
import { AppError } from '../errors';
import type { ModelClient } from '../agent/runtime';
import { parseAgentCliTarget, type Provider } from '../../shared/schemas/providers';
import { createAgentCliClient, type AgentCliDeps, type RunReport } from './agent-cli';

export interface ClientDeps {
  /** Decrypts a stored secret (main process only). */
  reveal: (secretRefId: string) => Promise<string>;
  cwd: string;
  onRun: (r: RunReport) => void;
  onStep?: AgentCliDeps['onStep'];
  /** Tests inject a fake CLI. */
  resolve?: AgentCliDeps['resolve'];
  /** Per-run overrides from the Assistant composer. */
  model?: string;
  effort?: string;
}

export async function modelClientFor(p: Provider, deps: ClientDeps): Promise<ModelClient> {
  if (p.kind !== 'agent-cli') throw new AppError('PROVIDER_FAILED', `Tasks cannot run with a ${p.kind} provider yet`);
  const t = parseAgentCliTarget(p.target);
  if (!t.ok) throw new AppError('PROVIDER_FAILED', 'The stored provider target is invalid');
  // The key is read once per task and lives only in this closure and the child's environment.
  const key = t.value.mode === 'api-key' && p.secretRefId ? await deps.reveal(p.secretRefId) : undefined;
  return createAgentCliClient({ target: deps.model ? { ...t.value, model: deps.model } : t.value, effort: deps.effort, apiKey: () => key, cwd: deps.cwd, onRun: deps.onRun, onStep: deps.onStep, resolve: deps.resolve });
}
