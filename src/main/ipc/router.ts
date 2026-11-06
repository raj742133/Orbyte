// IPC router (ARCHITECTURE §3): channel → origin → size → validate → authorize → call → validate response.
// Pure and Electron-free so it can be unit- and fuzz-tested. Never throws.
import { isChannel, type Channel } from '../../shared/ipc/channels';
import { CONTRACT, MAX_PAYLOAD_BYTES, type Req, type Res } from '../../shared/ipc/contract';
import type { ErrorCode, Result } from '../../shared/schemas/app';
import { AppError } from '../errors';
import { log, redactor as defaultRedactor, type Redactor } from '../redact';

export type Handlers = { [C in Channel]: (req: Req<C>) => Res<C> | Promise<Res<C>> };

export interface RouterOptions {
  handlers: Handlers;
  allowedOrigins: readonly string[];
  isSafeMode: () => boolean;
  redactor?: Redactor;
  maxPayloadBytes?: number;
}

/** `scheme://host[:port]`. `URL.origin` is "null" for custom schemes, so build it by hand. */
export function originOf(url: unknown): string | null {
  if (typeof url !== 'string' || url.length === 0) return null;
  try {
    const u = new URL(url);
    if (!u.host) return null;
    return `${u.protocol}//${u.host}`.toLowerCase();
  } catch {
    return null;
  }
}

/** Approximate serialized size; anything that cannot be measured counts as too large. */
function payloadBytes(payload: unknown): number {
  if (payload === undefined) return 0;
  try {
    const json = JSON.stringify(payload);
    return json === undefined ? 0 : Buffer.byteLength(json, 'utf8');
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

export function createRouter(opts: RouterOptions) {
  const r = opts.redactor ?? defaultRedactor;
  const max = opts.maxPayloadBytes ?? MAX_PAYLOAD_BYTES;
  const allowed = new Set(opts.allowedOrigins.map((o) => o.toLowerCase()));
  const fail = (code: ErrorCode, message: string): Result<never> => ({ ok: false, code, message: r.redact(message) });

  return async function dispatch(channel: unknown, senderUrl: unknown, payload: unknown): Promise<Result<unknown>> {
    try {
      if (!isChannel(channel)) return fail('UNKNOWN_CHANNEL', 'Unknown channel');
      const origin = originOf(senderUrl);
      if (!origin || !allowed.has(origin)) return fail('FORBIDDEN_ORIGIN', 'Sender origin is not allowed');
      if (payloadBytes(payload) > max) return fail('PAYLOAD_TOO_LARGE', 'Payload exceeds size limit');

      const entry = CONTRACT[channel];
      const parsed = entry.request.safeParse(payload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        return fail('VALIDATION', `Invalid request${issue ? ` at ${issue.path.join('.') || '(root)'}: ${issue.message}` : ''}`);
      }
      if (entry.permission === 'write' && opts.isSafeMode()) {
        return fail('SAFE_MODE', 'Orbyte is in read-only safe mode');
      }

      const handler = opts.handlers[channel] as (req: unknown) => unknown;
      const result = await handler(parsed.data);
      const out = entry.response.safeParse(result);
      if (!out.success) {
        log('error', `Response for ${channel} failed validation`, r);
        return fail('INTERNAL', 'Internal error');
      }
      return { ok: true, data: out.data };
    } catch (err) {
      if (err instanceof AppError) return fail(err.code, err.message);
      log('error', `Handler error on ${String(channel)}: ${err instanceof Error ? err.message : String(err)}`, r);
      return fail('INTERNAL', 'Internal error');
    }
  };
}

export type Dispatch = ReturnType<typeof createRouter>;
