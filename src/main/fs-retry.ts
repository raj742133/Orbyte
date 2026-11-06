// Bounded retry for Windows file locks (SECURITY R17): max 5 retries, exponential backoff, each logged.
const RETRYABLE = new Set(['EBUSY', 'EPERM', 'EACCES']);
export const RETRY_DELAYS_MS = [20, 40, 80, 160, 320] as const;

export type RetryLog = (msg: string) => void;

export async function withLockRetry<T>(
  label: string,
  op: () => Promise<T>,
  log: RetryLog = (m) => console.warn(m),
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await op();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (!RETRYABLE.has(code) || attempt >= RETRY_DELAYS_MS.length) throw err;
      const delay = RETRY_DELAYS_MS[attempt]!;
      log(`[fs-retry] ${label}: ${code}, retry ${attempt + 1}/${RETRY_DELAYS_MS.length} in ${delay} ms`);
      await sleep(delay);
    }
  }
}
