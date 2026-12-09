import type { VoiceProgress, VoiceText } from '../schemas/voice';
import type { ChromeFrame, ChromeState } from '../schemas/chrome';
import type { WebState } from '../schemas/web';
import type { AgentChangedEvent, EditorHighlightEvent } from '../schemas/editor';
import type { IdeDiffEvent, IdeStatus } from '../schemas/ide';
import type { UiPointEvent } from '../schemas/point';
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
  /** The code or command the step is writing or running (Write/Edit/Bash input), capped. Untrusted: render as plain text. */
  code?: string;
  /** A live draft update: show it in the preview only, not as a step in the list or log. */
  partial?: boolean;
  at: number;
}
/** Usage reported by a CLI after a run. Every field is optional: a CLI only reports what it exposes. Display only. */
export interface UsageEvent {
  cli: 'claude' | 'agy';
  at: number;
  inputTokens?: number;
  outputTokens?: number;
  /** Tokens in the model's context after the last call, and the model's window when the CLI reports it. */
  contextTokens?: number;
  contextWindow?: number;
  /** Subscription windows: used is 0..1, resetsAt is epoch seconds. */
  fiveHour?: { used: number; resetsAt?: number };
  sevenDay?: { used: number; resetsAt?: number };
}
export interface EventPayloads {
  'tasks:progress': TaskProgressEvent;
  'tasks:usage': UsageEvent;
  /** Files in the open workspace changed on disk (debounced). Carries no paths: the renderer re-reads through IPC. */
  'workspace:changed': { at: number; projectId?: string };
  /** A project opened or closed, or an agent run in one finished. */
  'projects:changed': { at: number };
  'terminal:data': TerminalDataEvent;
  'terminal:exit': TerminalExitEvent;
  'voice:text': VoiceText;
  'voice:progress': VoiceProgress;
  'chrome:frame': ChromeFrame;
  'chrome:state-changed': ChromeState;
  'web:state-changed': WebState;
  /** highlight_code / clear_highlights from the agent (validated in main). Labels are untrusted plain text. */
  'editor:highlight': EditorHighlightEvent;
  /** An agent tool wrote a board (.excalidraw) or TODO.md (validated in main). */
  'agent:changed': AgentChangedEvent;
  /** Claude Code IDE bridge state (validated in main). */
  'ide:status-changed': IdeStatus;
  /** A Claude Code openDiff appeared or is gone. tabName is untrusted plain text. */
  'ide:diff': IdeDiffEvent;
  /** The agent's point_at tool / `[[point:id]]` marker (validated in main). The label is untrusted plain text. */
  'ui:point': UiPointEvent;
}
export interface OrbyteEvents {
  on<E extends EventName>(name: E, cb: (payload: EventPayloads[E]) => void): () => void;
}
/** What the preload actually exposes: the request channels plus the event subscription. */
export type OrbyteBridge = OrbyteApi & { readonly events: OrbyteEvents };
