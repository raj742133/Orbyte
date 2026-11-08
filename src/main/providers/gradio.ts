// Gradio connector (Phase 3, blueprint §6). Main process only.
// Nothing is assumed: endpoints come from view_api(), and queue / quota / auth / transport / cold-start failures are
// kept apart. Retries are bounded with full jitter, share one per-call time budget, and never repeat a quota or
// auth failure (SECURITY R11). The client's cancel() POSTs /cancel then /reset for queued and running jobs alike and swallows failures; whether the server stops a started job is UNKNOWN, so cancel stays best effort.
import { z } from 'zod';

/** The slice of `@gradio/client` this module uses. The real client is wrapped by `connectGradio`; tests inject a fake. */
export interface GradioJob extends AsyncIterable<unknown> {
  cancel(): Promise<void>;
}
export interface GradioClientLike {
  view_api(): Promise<unknown>;
  submit(endpoint: string, data: unknown[]): GradioJob;
}

export type GradioErrorKind = 'queue-full' | 'quota' | 'auth' | 'cold-start' | 'timeout' | 'cancelled' | 'transport' | 'application' | 'unknown';

export class GradioError extends Error {
  constructor(
    readonly kind: GradioErrorKind,
    message: string,
    readonly attempts: number,
  ) {
    super(message);
    this.name = 'GradioError';
  }
}

/**
 * Heuristic classification. The docs do not state the thrown error shape or the ZeroGPU quota-exhaustion message,
 * so this reads status/code fields and message text and falls back to `unknown`. Verified from @gradio/client 2.7.2
 * source: queue-full is "This application is currently busy", fetch failure is "Connection errored out", 422 is
 * code `validation_error`; the client has no 401/403/429/quota-specific branch and the word "quota" never appears,
 * so quota/auth text depends on what the server puts in `detail`. Treat `quota` as likely, not proven.
 */
export function classifyGradioFailure(input: unknown): GradioErrorKind {
  const o = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  const status = Number(o['status'] ?? o['statusCode'] ?? NaN);
  const text = [o['message'], o['code'], o['title'], typeof input === 'string' ? input : '']
    .filter((v): v is string => typeof v === 'string')
    .join(' ')
    .toLowerCase();
  if (text.includes('validation_error')) return 'application'; // client 2.7.2: HTTP 422 -> code 'validation_error'
  if (status === 401 || status === 403 || /\b(unauthori[sz]ed|forbidden|invalid (user )?token|not logged in)\b/.test(text)) return 'auth';
  if (/\b(quota|gpu (time|limit)|exceeded your)\b/.test(text)) return 'quota';
  if (/(queue is (full|too long)|queue full|too many (users|requests)|max(imum)? queue|currently busy)/.test(text)) return 'queue-full';
  if (status === 429) return 'queue-full'; // 429 without quota wording: treat as rate/queue pressure, not quota
  if (/(sleeping|starting|building|cold start|loading model|runtime error.*starting)/.test(text)) return 'cold-start';
  if (/(connection errored out|econnreset|econnrefused|enotfound|etimedout|fetch failed|network|socket|eai_again|5\d\d)/.test(text) || (status >= 500 && status < 600)) return 'transport';
  if (/timeout|timed out/.test(text)) return 'timeout';
  return text ? 'unknown' : 'unknown';
}

const RETRYABLE: ReadonlySet<GradioErrorKind> = new Set(['queue-full', 'cold-start', 'transport']);

// --- endpoint discovery ----------------------------------------------------

const EndpointInfo = z.object({ parameters: z.array(z.unknown()).optional(), returns: z.array(z.unknown()).optional() }).passthrough();
const ApiInfo = z.object({
  named_endpoints: z.record(z.string(), EndpointInfo).default({}),
  unnamed_endpoints: z.record(z.string(), EndpointInfo).default({}),
});

export interface DiscoveredEndpoint {
  name: string;
  named: boolean;
  parameterCount: number | 'unknown';
  returnCount: number | 'unknown';
}

/** List endpoints from view_api(). Never invents `/predict`; an unparseable reply yields no endpoints and an error. */
export async function discoverEndpoints(client: GradioClientLike): Promise<DiscoveredEndpoint[]> {
  const parsed = ApiInfo.safeParse(await client.view_api());
  if (!parsed.success) throw new GradioError('application', 'view_api returned an unrecognised shape', 1);
  const out: DiscoveredEndpoint[] = [];
  for (const [named, group] of [
    [true, parsed.data.named_endpoints],
    [false, parsed.data.unnamed_endpoints],
  ] as const) {
    for (const [name, info] of Object.entries(group)) {
      out.push({
        name,
        named,
        parameterCount: info.parameters ? info.parameters.length : 'unknown',
        returnCount: info.returns ? info.returns.length : 'unknown',
      });
    }
  }
  return out;
}

// --- running a job ---------------------------------------------------------

export interface StatusUpdate {
  stage: string;
  position?: number;
  queueSize?: number;
  etaSeconds?: number;
}

export interface RetryPolicy {
  /** Total attempts including the first. */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export interface RunOptions {
  client: GradioClientLike;
  endpoint: string;
  data: unknown[];
  /** Hard cap for the whole call including retries and waits. */
  budgetMs: number;
  retry?: RetryPolicy;
  signal?: AbortSignal;
  onStatus?: (s: StatusUpdate) => void;
  /** Injectable for tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

export interface RunResult {
  data: unknown[];
  attempts: number;
  /** Set when a retry waited on the queue or a cold start, so the UI can say why it was slow. */
  waitedFor: GradioErrorKind[];
}

export const DEFAULT_RETRY: RetryPolicy = { maxAttempts: 3, baseDelayMs: 1_000, maxDelayMs: 15_000 };

const realSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
  });

/** Full jitter: uniform in [0, min(max, base * 2^(attempt-1))]. */
export function backoffMs(attempt: number, p: RetryPolicy, random: () => number): number {
  return Math.floor(random() * Math.min(p.maxDelayMs, p.baseDelayMs * 2 ** (attempt - 1)));
}

type Outcome = { ok: true; data: unknown[] } | { ok: false; kind: GradioErrorKind; message: string; started: boolean };

async function attemptOnce(o: RunOptions, deadline: number, now: () => number): Promise<Outcome> {
  let started = false;
  let job: GradioJob;
  try {
    job = o.client.submit(o.endpoint, o.data);
  } catch (err) {
    return { ok: false, kind: classifyGradioFailure(err), message: String((err as Error)?.message ?? err), started };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = new Promise<'stop'>((resolve) => {
    const left = Math.max(0, deadline - now());
    timer = setTimeout(() => resolve('stop'), left);
    o.signal?.addEventListener('abort', () => resolve('stop'), { once: true });
  });
  const cancel = () => void job.cancel().catch(() => undefined); // best effort: only a queued, not-started job is cancelled
  let last: unknown[] | null = null;
  try {
    const it = job[Symbol.asyncIterator]();
    for (;;) {
      const next = await Promise.race([it.next(), stop]);
      if (next === 'stop') {
        cancel();
        return { ok: false, kind: o.signal?.aborted ? 'cancelled' : 'timeout', message: o.signal?.aborted ? 'Cancelled' : 'Time budget exhausted', started };
      }
      if (next.done) break;
      const ev = next.value as Record<string, unknown>;
      if (ev['type'] === 'status') {
        const stage = String(ev['stage'] ?? 'unknown');
        if (stage === 'generating' || stage === 'streaming' || stage === 'complete') started = true;
        o.onStatus?.({
          stage,
          position: typeof ev['position'] === 'number' ? ev['position'] : undefined,
          queueSize: typeof ev['size'] === 'number' ? ev['size'] : undefined,
          etaSeconds: typeof ev['eta'] === 'number' ? ev['eta'] : undefined,
        });
        if (stage === 'error') {
          cancel();
          return { ok: false, kind: classifyGradioFailure(ev), message: String(typeof ev['message'] === 'string' ? ev['message'] : 'Gradio reported an error'), started };
        }
      } else if (ev['type'] === 'data' && Array.isArray(ev['data'])) {
        last = ev['data'];
      }
    }
  } catch (err) {
    return { ok: false, kind: classifyGradioFailure(err), message: String((err as Error)?.message ?? err), started };
  } finally {
    clearTimeout(timer);
  }
  return last ? { ok: true, data: last } : { ok: false, kind: 'application', message: 'Job finished without data', started };
}

/**
 * Run one Gradio call with bounded retries. Only queue-full, cold-start and transport failures are retried, and a
 * transport failure is retried only if the job never started (otherwise a second submit could repeat work).
 */
export async function runGradioJob(o: RunOptions): Promise<RunResult> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? realSleep;
  const random = o.random ?? Math.random;
  const policy = o.retry ?? DEFAULT_RETRY;
  const deadline = now() + o.budgetMs;
  const waitedFor: GradioErrorKind[] = [];

  for (let attempt = 1; ; attempt++) {
    if (o.signal?.aborted) throw new GradioError('cancelled', 'Cancelled', attempt - 1);
    const out = await attemptOnce(o, deadline, now);
    if (out.ok) return { data: out.data, attempts: attempt, waitedFor };
    const retryable = RETRYABLE.has(out.kind) && !(out.kind === 'transport' && out.started);
    if (!retryable || attempt >= policy.maxAttempts) throw new GradioError(out.kind, out.message, attempt);
    const delay = backoffMs(attempt, policy, random);
    if (now() + delay >= deadline) throw new GradioError('timeout', `Time budget would be exceeded waiting to retry after ${out.kind}`, attempt);
    waitedFor.push(out.kind);
    await sleep(delay, o.signal);
  }
}

// --- real client -----------------------------------------------------------

/**
 * Connect with the real `@gradio/client`. Called only from main with a token fetched via `secrets.reveal`; the token
 * is never logged or returned. This is not exercised by the offline test suite (no live Space calls were approved).
 */
export async function connectGradio(target: string, token?: string): Promise<GradioClientLike> {
  const { Client } = await import('@gradio/client');
  const client = await Client.connect(target, token?.startsWith('hf_') ? { token: token as `hf_${string}` } : {});
  return {
    view_api: () => client.view_api(),
    submit: (endpoint, data) => client.submit(endpoint, data) as unknown as GradioJob,
  };
}
