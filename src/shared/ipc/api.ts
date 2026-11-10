// Type of `window.orbyte`, derived from the contract. Types only; no runtime code.
import type { Result } from '../schemas/app';
import type { TerminalDataEvent, TerminalExitEvent } from '../schemas/terminal';
import type { Channel, EventName } from './channels';
import type { Req, Res } from './contract';

type Split<C> = C extends `${infer N}:${infer M}` ? [N, M] : never;
type Namespaces = Split<Channel>[0];
type MethodsOf<N extends string> = Extract<Channel, `${N}:${string}`>;
type Call<C extends Channel> = undefined extends Req<C>
  ? (arg?: Req<C>) => Promise<Result<Res<C>>>
  : (arg: Req<C>) => Promise<Result<Res<C>>>;

export type OrbyteApi = {
  readonly [N in Namespaces]: { readonly [C in MethodsOf<N> as Split<C>[1]]: Call<C> };
};

/** One live step from a running agent task. `text` is untrusted model/CLI output: render as plain text only. */
export interface TaskProgressEvent {
  taskId: string;
  text: string;
  at: number;
}
export interface EventPayloads {
  'tasks:progress': TaskProgressEvent;
  /** Files in the open workspace changed on disk (debounced). Carries no paths: the renderer re-reads through IPC. */
  'workspace:changed': { at: number };
  'terminal:data': TerminalDataEvent;
  'terminal:exit': TerminalExitEvent;
}
export interface OrbyteEvents {
  on<E extends EventName>(name: E, cb: (payload: EventPayloads[E]) => void): () => void;
}
/** What the preload actually exposes: the request channels plus the event subscription. */
export type OrbyteBridge = OrbyteApi & { readonly events: OrbyteEvents };
