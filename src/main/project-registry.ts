// ProjectRegistry: the open projects of this app, by id. Phase 2 of docs/PLAN_VOICE_BROWSER_PROJECTS.md.
// A scoped IPC call names a project with an optional `projectId`; omitted means the default project, so a
// single-project app behaves exactly as before. The renderer only ever sends an id; paths stay inside each context.
import { AppError } from './errors';
import type { Handlers } from './ipc/router';
import type { Channel } from '../shared/ipc/channels';
import type { ProjectContext } from './project-context';

export const DEFAULT_PROJECT_ID = 'default';

export interface ProjectRegistry {
  add(ctx: ProjectContext): void;
  /** Resolves a project; an omitted id means the default project. Unknown ids throw NOT_FOUND. */
  get(id?: string): ProjectContext;
  list(): ProjectContext[];
  remove(id: string): Promise<boolean>;
  /** True while any project still has a process to stop. */
  readonly busy: boolean;
  shutdown(): Promise<void>;
}

export function createProjectRegistry(): ProjectRegistry {
  const map = new Map<string, ProjectContext>();
  return {
    add(ctx) {
      if (map.has(ctx.id)) throw new AppError('VALIDATION', 'A project with this id is already open');
      map.set(ctx.id, ctx);
    },
    get(id = DEFAULT_PROJECT_ID) {
      const c = map.get(id);
      if (!c) throw new AppError('NOT_FOUND', 'Unknown project');
      return c;
    },
    list: () => [...map.values()],
    async remove(id) {
      const c = map.get(id);
      if (!c) return false;
      await c.shutdown();
      map.delete(id);
      return true;
    },
    get busy() {
      return [...map.values()].some((c) => c.busy);
    },
    async shutdown() {
      await Promise.all([...map.values()].map((c) => c.shutdown()));
    },
  };
}

/**
 * Turns per-project handlers into handlers that pick the project from the request's `projectId`.
 * `make` builds the handlers for one context; it is called per request, so it must be cheap and stateless.
 */
export function scopedHandlers<K extends Channel>(
  registry: ProjectRegistry,
  keys: readonly K[],
  make: (ctx: ProjectContext) => Pick<Handlers, K>,
): Pick<Handlers, K> {
  const out: Record<string, (req: unknown) => unknown> = {};
  for (const k of keys) {
    out[k] = (req) => {
      let rest: unknown = req;
      let projectId: string | undefined;
      if (req && typeof req === 'object') {
        const { projectId: pid, ...others } = req as Record<string, unknown>;
        projectId = typeof pid === 'string' ? pid : undefined;
        rest = Object.keys(others).length ? others : undefined;
      }
      const h = make(registry.get(projectId))[k] as (r: unknown) => unknown;
      return h(rest);
    };
  }
  return out as Pick<Handlers, K>;
}
