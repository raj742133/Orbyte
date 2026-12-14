// Which project a pane belongs to. Every project view gets its own api whose scoped calls carry that project's id,
// so panes keep using `useApi()` and never handle ids themselves. The default project sends no id (unchanged calls).
import { createContext, useContext } from 'react';
import type { OrbyteBridge } from '../../shared/ipc/api';

const SCOPED = new Set(['workspace', 'git', 'terminal', 'preview', 'proof', 'context', 'missions', 'scm', 'lint', 'tools', 'ai']);
const SCOPED_TASKS = new Set(['run', 'undo', 'cancel', 'list']);
/** github: only publish talks about a project's folder; sign-in state is app-wide. */
const SCOPED_GITHUB = new Set(['publishCheck', 'publish', 'pulls', 'issues', 'createPull']);
/** notion: the token is app-wide; the database link and the sync belong to a project. */
const SCOPED_NOTION = new Set(['status', 'link', 'unlink', 'sync', 'today', 'setDone', 'add']);

export function scopedApi(api: OrbyteBridge, projectId: string): OrbyteBridge {
  if (projectId === 'default') return api;
  // Plain objects, not Proxies: the bridge exposed by the preload is frozen, and a Proxy over a read-only property
  // must return that exact value, so a Proxy would throw on every access.
  const out: Record<string, unknown> = {};
  for (const [ns, group] of Object.entries(api as unknown as Record<string, unknown>)) {
    if (ns === 'events' || !group || typeof group !== 'object' || (!SCOPED.has(ns) && ns !== 'tasks' && ns !== 'github' && ns !== 'notion')) {
      out[ns] = group;
      continue;
    }
    const wrapped: Record<string, unknown> = {};
    for (const [method, fn] of Object.entries(group as Record<string, unknown>)) {
      wrapped[method] =
        typeof fn !== 'function' || (ns === 'tasks' && !SCOPED_TASKS.has(method)) || (ns === 'github' && !SCOPED_GITHUB.has(method)) || (ns === 'notion' && !SCOPED_NOTION.has(method))
          ? fn
          : (arg?: unknown) =>
              (fn as (a: unknown) => unknown)({ ...(arg && typeof arg === 'object' ? arg : {}), projectId });
    }
    out[ns] = wrapped;
  }
  return out as unknown as OrbyteBridge;
}

export const ApiContext = createContext<OrbyteBridge | null>(null);
/** The id of the project this view belongs to ('default' for the first one). */
export const ProjectIdContext = createContext('default');
export const useProjectId = (): string => useContext(ProjectIdContext);
/** True for the project tab the user is looking at; hidden projects stay mounted so their terminals keep running. */
export const ActiveContext = createContext(true);
export const useApi = (): OrbyteBridge => useContext(ApiContext) ?? window.orbyte;
export const useIsActive = () => useContext(ActiveContext);
