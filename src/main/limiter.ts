// Global concurrency limiter shared by every project (Phase 3 of docs/PLAN_VOICE_BROWSER_PROJECTS.md).
// Callers wait in FIFO order for a slot; a waiter can be abandoned through an AbortSignal.
export interface Limiter {
  /** Resolves with a release function once a slot is free. Rejects (and leaves the queue) if the signal aborts first. */
  acquire(signal?: AbortSignal): Promise<() => void>;
  readonly running: number;
  readonly max: number;
  readonly waiting: number;
}

export function createLimiter(max: number): Limiter {
  let running = 0;
  const queue: Array<{ grant: () => void }> = [];
  const release = () => {
    running--;
    queue.shift()?.grant();
  };
  const take = () => {
    running++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      release();
    };
  };
  return {
    acquire(signal) {
      if (signal?.aborted) return Promise.reject(new Error('aborted'));
      if (running < max) return Promise.resolve(take());
      return new Promise((resolve, reject) => {
        const entry = {
          grant: () => {
            signal?.removeEventListener('abort', onAbort);
            resolve(take());
          },
        };
        const onAbort = () => {
          const i = queue.indexOf(entry);
          if (i >= 0) queue.splice(i, 1);
          reject(new Error('aborted'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        queue.push(entry);
      });
    },
    max,
    get running() {
      return running;
    },
    get waiting() {
      return queue.length;
    },
  };
}
