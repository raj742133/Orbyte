// Single-agent, approval-first runtime (Phase 4, blueprint §16). The model is untrusted: every turn is parsed with
// ModelTurn before anything acts on it. A patch reaches disk only through PatchEngine.apply after a user decision
// arrives through the ApprovalBroker. Every step is written to the Flight Recorder.
import { AppError } from '../errors';
import type { PatchEngine } from '../patch/engine';
import type { Recorder } from './recorder';
import { ModelTurn } from '../../shared/schemas/agent';

export type Decision = 'approve' | 'reject';

class Cancelled extends Error {}

/** Holds one pending decision per patch. Only decide() (the IPC approvals:decide handler) can resolve it. */
export interface ApprovalBroker {
  wait(taskId: string, patchId: string, signal: AbortSignal): Promise<Decision>;
  decide(taskId: string, patchId: string, decision: Decision): void;
  pending(): Array<{ taskId: string; patchId: string }>;
}

export function createApprovalBroker(): ApprovalBroker {
  const waiting = new Map<string, { taskId: string; resolve: (d: Decision) => void }>();
  return {
    wait(taskId, patchId, signal) {
      return new Promise<Decision>((resolve, reject) => {
        if (signal.aborted) return reject(new Cancelled());
        const onAbort = () => {
          waiting.delete(patchId);
          reject(new Cancelled());
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiting.set(patchId, {
          taskId,
          resolve: (d) => {
            signal.removeEventListener('abort', onAbort);
            waiting.delete(patchId);
            resolve(d);
          },
        });
      });
    },
    decide(taskId, patchId, decision) {
      const w = waiting.get(patchId);
      // The task id must match too, so a decision cannot be routed to another task's patch.
      if (!w || w.taskId !== taskId) throw new AppError('NOT_FOUND', 'No patch is waiting for that decision');
      w.resolve(decision);
    },
    pending: () => [...waiting].map(([patchId, w]) => ({ taskId: w.taskId, patchId })),
  };
}

export interface ModelClient {
  /** Returns raw, untrusted output. It is validated by the runtime, never trusted as typed. */
  next(input: { taskId?: string; prompt: string; history: readonly string[]; signal: AbortSignal }): Promise<unknown>;
}

export interface AgentRuntime {
  /** `seed` is the earlier conversation of a continued chat; it is given to the model as context. */
  run(taskId: string, prompt: string, signal: AbortSignal, seed?: string[]): Promise<'completed' | 'failed' | 'cancelled'>;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const errCode = (e: unknown) => (e instanceof AppError ? e.code : 'INTERNAL');

export function createAgentRuntime(deps: {
  engine: PatchEngine;
  recorder: Recorder;
  model: ModelClient;
  broker: ApprovalBroker;
  maxSteps?: number;
}): AgentRuntime {
  const { engine, recorder: rec, model, broker } = deps;
  const maxSteps = deps.maxSteps ?? 8;

  async function step(taskId: string, prompt: string, history: string[], signal: AbortSignal): Promise<'final' | 'continue'> {
    const raw = await model.next({ taskId, prompt, history, signal });
    if (signal.aborted) throw new Cancelled();
    const parsed = ModelTurn.safeParse(raw);
    if (!parsed.success) {
      throw new AppError('VALIDATION', `Model output was rejected: ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}`);
    }
    const turn = parsed.data;
    rec.append(taskId, { type: 'model.response', summary: turn.message.slice(0, 200) || turn.type, payload: { type: turn.type, message: turn.message, ops: turn.type === 'patch' ? turn.ops.map((o) => o.path) : [] } });
    if (turn.type === 'final') return 'final';

    for (const op of turn.ops) {
      let patch;
      try {
        patch = await engine.prepare(op);
      } catch (e) {
        rec.append(taskId, { type: 'patch.rejected-by-engine', summary: `${op.path}: ${errText(e)}`, payload: { path: op.path, code: errCode(e) } });
        history.push(`Patch to ${op.path} was not prepared: ${errText(e)}`);
        continue;
      }
      rec.savePatch(taskId, { id: patch.id, path: patch.path, baseHash: patch.baseHash, newHash: patch.newHash, diff: patch.diff });
      rec.append(taskId, { type: 'patch.prepared', summary: `Prepared ${patch.path}`, artifactId: patch.id, payload: { path: patch.path } });
      rec.setStatus(taskId, 'awaiting-approval', { type: 'approval.requested', summary: `Approve change to ${patch.path}?`, artifactId: patch.id });

      let decision: Decision;
      try {
        decision = await broker.wait(taskId, patch.id, signal);
      } catch (e) {
        engine.reject(patch.id);
        rec.setPatchState(patch.id, 'expired');
        throw e;
      }

      if (decision === 'reject') {
        engine.reject(patch.id);
        rec.setPatchState(patch.id, 'rejected');
        rec.setStatus(taskId, 'running', { type: 'approval.rejected', summary: `Rejected ${patch.path}`, artifactId: patch.id });
        history.push(`The user rejected the change to ${patch.path}.`);
        continue;
      }
      engine.approve(patch.id);
      rec.setPatchState(patch.id, 'approved');
      rec.setStatus(taskId, 'running', { type: 'approval.granted', summary: `Approved ${patch.path}`, artifactId: patch.id });
      try {
        await engine.apply(patch.id); // re-checks the base hash; a stale patch throws CONFLICT
        rec.setPatchState(patch.id, 'applied');
        rec.append(taskId, { type: 'patch.applied', summary: `Applied ${patch.path}`, artifactId: patch.id });
        history.push(`Applied the change to ${patch.path}.`);
      } catch (e) {
        rec.setPatchState(patch.id, 'failed');
        rec.append(taskId, { type: 'patch.failed', summary: `${patch.path}: ${errText(e)}`, artifactId: patch.id, payload: { code: errCode(e) } });
        history.push(`The change to ${patch.path} could not be applied: ${errText(e)}`);
      }
    }
    return 'continue';
  }

  return {
    async run(taskId, prompt, signal, seed) {
      const history: string[] = seed ? [...seed] : [];
      rec.setStatus(taskId, 'running');
      try {
        for (let i = 0; i < maxSteps; i++) {
          if (signal.aborted) throw new Cancelled();
          if ((await step(taskId, prompt, history, signal)) === 'final') {
            rec.setStatus(taskId, 'completed');
            return 'completed';
          }
        }
        rec.setStatus(taskId, 'failed', { type: 'error', summary: `Stopped after ${maxSteps} steps without a final answer`, payload: { code: 'MAX_STEPS' } });
        return 'failed';
      } catch (e) {
        if (e instanceof Cancelled || signal.aborted) {
          rec.setStatus(taskId, 'cancelled', { summary: 'Cancelled by the user' });
          return 'cancelled';
        }
        rec.setStatus(taskId, 'failed', { type: 'error', summary: errText(e), payload: { code: errCode(e) } });
        return 'failed';
      }
    },
  };
}
