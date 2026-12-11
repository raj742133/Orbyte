// IPC handlers for project memory. The renderer names a file from a fixed list; it never supplies a path.
import { AppError } from '../errors';
import type { Handlers } from '../ipc/router';
import type { Workspace } from '../workspace';
import { DIGEST_BUDGET, DIGEST_BUDGET_ANTIGRAVITY } from '../../shared/schemas/context';
import type { ContextService } from './service';
import { DRAFT_PROMPT } from './draft';
import type { HookManager } from './hooks';

/** Main-process hooks for the model-drafted update. Kept as closures so this file never touches providers or the recorder directly. */
export interface DraftDeps {
  info: (providerId: string) => { label: string; billing: string; kind: string };
  /** Runs one task turn and returns the model's final reply text. */
  run: (providerId: string, prompt: string) => Promise<string>;
}

export const CONTEXT_KEYS = [
  'context:status',
  'context:read',
  'context:proposals',
  'context:history',
  'context:preview',
  'context:init',
  'context:propose',
  'context:decide',
  'context:restore',
  'context:disable',
  'context:delete',
  'context:projectionPlan',
  'context:projectionApply',
  'context:projectionRemove',
  'context:inboxIngest',
  'context:outside',
  'context:draftInfo',
  'context:draftRun',
  'context:hooksStatus',
  'context:hooksInstall',
  'context:hooksUninstall',
] as const;

function need<T>(v: T | undefined): T {
  if (!v) throw new AppError('VALIDATION', 'Hooks are not available');
  return v;
}

export function contextHandlers(svc: ContextService, workspace: () => Workspace | null, draft?: DraftDeps, hooks?: HookManager): Pick<Handlers, (typeof CONTEXT_KEYS)[number]> {
  const ws = (): Workspace => {
    const w = workspace();
    if (!w) throw new AppError('NO_WORKSPACE', 'Open a folder first');
    return w;
  };
  return {
    'context:status': () => svc.status(ws()),
    'context:read': ({ file }) => svc.read(ws(), file),
    'context:proposals': async () => ({ proposals: await svc.proposals(ws()) }),
    'context:history': async ({ file }) => ({ entries: await svc.history(ws(), file) }),
    'context:preview': ({ providerKind }) => svc.buildInjection(ws(), { budget: providerKind === 'agent-cli' ? DIGEST_BUDGET_ANTIGRAVITY : DIGEST_BUDGET }),
    // scopedHandlers turns an empty request ({}) into undefined, so the request may be missing.
    'context:init': async (req) => ({ proposals: (await svc.init(ws(), { seedFromExisting: req?.seedFromExisting, refreshFromExisting: req?.refreshFromExisting })).proposals }),
    'context:propose': ({ file, content, baseSha, source }) => svc.propose(ws(), { file, content, baseSha, source }),
    'context:decide': ({ proposalId, decision, editedContent }) => svc.decide(ws(), { proposalId, decision, ...(editedContent !== undefined ? { editedContent } : {}) }),
    'context:restore': ({ file, sha256 }) => svc.restore(ws(), { file, sha256 }),
    'context:projectionPlan': () => svc.projectionPlan(ws()),
    'context:projectionApply': ({ target, beforeSha }) => svc.projectionApply(ws(), { target, beforeSha }),
    'context:projectionRemove': () => svc.projectionRemove(ws()),
    'context:inboxIngest': async () => ({ proposal: await svc.inboxIngest(ws()) }),
    'context:outside': () => svc.outside(ws()),
    'context:draftInfo': ({ providerId }) => {
      if (!draft) throw new AppError('VALIDATION', 'Drafting is not available');
      const i = draft.info(providerId);
      return { ...i, note: `This runs one turn on ${i.label} (${i.billing}). The reply becomes a proposal you review; nothing is applied.` };
    },
    'context:draftRun': async ({ providerId }) => {
      if (!draft) throw new AppError('VALIDATION', 'Drafting is not available');
      const reply = await draft.run(providerId, DRAFT_PROMPT);
      return { proposal: await svc.draftFromReply(ws(), reply) };
    },
    'context:hooksStatus': () => need(hooks).status(),
    'context:hooksInstall': ({ beforeSha }) => need(hooks).install(beforeSha),
    'context:hooksUninstall': () => need(hooks).uninstall(),
    'context:disable': async () => {
      await svc.disable(ws());
      return { ok: true as const };
    },
    'context:delete': async () => {
      await svc.remove(ws());
      return { ok: true as const };
    },
  };
}
