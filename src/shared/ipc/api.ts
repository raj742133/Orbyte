// Type of `window.orbyte`, derived from the contract. Types only; no runtime code.
import type { Result } from '../schemas/app';
import type { Channel } from './channels';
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
