// Single-agent, approval-first runtime (Phase 4, blueprint §16). The model is untrusted: every turn is parsed with
// ModelTurn before anything acts on it. A patch reaches disk only through PatchEngine.apply after a user decision
// arrives through the ApprovalBroker. Every step is written to the Flight Recorder.
import { AppError } from '../errors';
import { makeDiff, type PatchEngine } from '../patch/engine';
import type { Recorder } from './recorder';
import { ModelTurn } from '../../shared/schemas/agent';

/** Approve, reject, or approve only some change blocks of the patch (per-hunk accept). */
export type Decision = 'approve' | 'reject' | { keep: number[] };

/** Bounded autonomy (Phase 5). Present only when the renderer opted this run in; the model cannot set it. */
export interface Autonomy {
  maxSteps: number;
  maxPatches: number;
  maxFiles: number;
  maxMs: number;
}
export const DEFAULT_AUTONOMY: Autonomy = { maxSteps: 20, maxPatches: 10, maxFiles: 10, maxMs: 10 * 60_000 };

const SENSITIVE_FILES = new Set(['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', '.npmrc', '.yarnrc', '.yarnrc.yml']);
const SENSITIVE_DIRS = new Set(['.github', '.vscode', '.husky', '.idea']);

/** Files that can run code or change trust when written. These always need a click, even in autonomous mode. */
export function isSensitivePath(p: string): boolean {
  const segs = p
    .replace(/\\/g, '/')
    .split('/')
    // Windows ignores trailing dots/spaces and treats `name:stream` as the same file.
    .map((s) => s.split(':')[0]!.replace(/[. ]+$/, '').toLowerCase())
    .filter((s) => s !== '' && s !== '.');
  if (segs.length === 0) return true;
  if (segs.some((s) => s.startsWith('.git') || s.startsWith('.orbyte') || SENSITIVE_DIRS.has(s))) return true;
  const base = segs[segs.length - 1]!;
  // 8.3 short names (PACKAG~1.JSO) cannot be mapped reliably, so any `~digit` name needs a click.
  return base.startsWith('.env') || SENSITIVE_FILES.has(base) || /~\d/.test(base);
}

class Cancelled extends Error {}

/** Full text of a waiting patch for the in-editor review: the file before and the file as proposed (engine output, never the model's). */
export interface PatchPreview {
  path: string;
  /** null when the patch creates the file. */
  base: string | null;
  proposed: string;
  /** The engine's full-file diff; its change blocks are what `keep` indexes. */
  diff: string;
}

/** Holds one pending decision per patch. Only decide() (the IPC approvals:decide handler) can resolve it. */
export interface ApprovalBroker {
  wait(taskId: string, patchId: string, signal: AbortSignal, preview?: () => PatchPreview): Promise<Decision>;
  decide(taskId: string, patchId: string, decision: Decision): void;
  pending(): Array<{ taskId: string; patchId: string }>;
  /** The base and proposed text of a patch that is still waiting; NOT_FOUND otherwise (or when the task id does not match). */
  preview(taskId: string, patchId: string): PatchPreview;
}

export function createApprovalBroker(): ApprovalBroker {
  const waiting = new Map<string, { taskId: string; resolve: (d: Decision) => void; preview?: () => PatchPreview }>();
  return {
    preview(taskId, patchId) {
      const w = waiting.get(patchId);
      if (!w || w.taskId !== taskId) throw new AppError('NOT_FOUND', 'No patch is waiting for that decision');
      if (!w.preview) throw new AppError('NOT_FOUND', 'This change has no preview');
      return w.preview();
    },
    wait(taskId, patchId, signal, preview) {
      return new Promise<Decision>((resolve, reject) => {
        if (signal.aborted) return reject(new Cancelled());
        const onAbort = () => {
          waiting.delete(patchId);
          reject(new Cancelled());
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiting.set(patchId, {
          taskId,
          ...(preview ? { preview } : {}),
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
  autonomy?: Autonomy;
  /** Called after a patch was written to disk (checkpoint bookkeeping). */
  onApplied?: (patchId: string) => void;
}): AgentRuntime {
  const { engine, recorder: rec, model, broker } = deps;
  const maxSteps = deps.maxSteps ?? deps.autonomy?.maxSteps ?? 8;
  const auto = { patches: 0, files: new Set<string>(), startedAt: Date.now() };

  /** Why this patch still needs a click in autonomous mode, or null when it may be auto-approved. */
  function manualReason(path: string): string | null {
    const a = deps.autonomy;
    if (!a) return 'approval-first mode';
    if (isSensitivePath(path)) return 'sensitive path';
    if (auto.patches >= a.maxPatches) return 'patch budget reached';
    if (!auto.files.has(path) && auto.files.size >= a.maxFiles) return 'file budget reached';
    if (Date.now() - auto.startedAt >= a.maxMs) return 'time budget reached';
    return null;
  }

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
      if (signal.aborted) throw new Cancelled();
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
      const reason = manualReason(patch.path);
      const isAuto = reason === null;

      let decision: Decision;
      if (isAuto) {
        decision = 'approve';
      } else {
        const why = deps.autonomy ? ` (needs approval: ${reason})` : '';
        rec.setStatus(taskId, 'awaiting-approval', { type: 'approval.requested', summary: `Approve change to ${patch.path}?${why}`, artifactId: patch.id });
        try {
          const id = patch.id;
          decision = await broker.wait(taskId, id, signal, () => {
            const p = engine.get(id);
            return { path: p.path, base: p.before, proposed: p.newContent, diff: makeDiff(p.path, p.before ?? '', p.newContent) };
          });
        } catch (e) {
          engine.reject(patch.id);
          rec.setPatchState(patch.id, 'expired');
          throw e;
        }
      }

      if (decision === 'reject') {
        engine.reject(patch.id);
        rec.setPatchState(patch.id, 'rejected');
        rec.setStatus(taskId, 'running', { type: 'approval.rejected', summary: `Rejected ${patch.path}`, artifactId: patch.id });
        history.push(`The user rejected the change to ${patch.path}.`);
        continue;
      }
      if (typeof decision === 'object') {
        const narrowed = engine.narrow(patch.id, decision.keep);
        rec.append(taskId, { type: 'approval.partial', summary: `Kept ${decision.keep.length} of the proposed changes to ${patch.path}`, artifactId: patch.id, payload: { kept: decision.keep, newHash: narrowed.newHash } });
        history.push(`The user accepted only some of the changes to ${patch.path}; the others were skipped.`);
      }
      engine.approve(patch.id);
      rec.setPatchState(patch.id, 'approved');
      rec.setStatus(taskId, 'running', isAuto ? { type: 'approval.granted', summary: `Auto-approved ${patch.path} (autonomous mode)`, artifactId: patch.id, payload: { auto: true } } : { type: 'approval.granted', summary: `Approved ${patch.path}`, artifactId: patch.id });
      try {
        await engine.apply(patch.id); // re-checks the base hash; a stale patch throws CONFLICT
        rec.setPatchState(patch.id, 'applied');
        rec.append(taskId, { type: 'patch.applied', summary: `Applied ${patch.path}`, artifactId: patch.id });
        if (isAuto) {
          auto.patches++;
          auto.files.add(patch.path);
        }
        deps.onApplied?.(patch.id);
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
