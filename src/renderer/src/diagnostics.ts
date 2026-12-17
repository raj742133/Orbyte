// The window's own error and freeze log for problem reports (Settings > Report a problem). Uncaught errors, rejected
// promises and main-thread stalls are kept as short lines, newest last, in memory and localStorage (so the lines from
// a window that froze or reloaded are still there). Nothing leaves this PC; Rust redacts the report again.

const KEY = 'orbyte:diag';
const MAX = 50;
const FREEZE_MS = 5000;

let lines: string[] = [];

export function recentProblems(): string[] {
  return [...lines];
}

/** Adds one line (trimmed to 500 characters), keeping the newest MAX. Exported for tests. */
export function noteProblem(line: string, now = new Date()): void {
  const one = `${now.toISOString()} ${line.replace(/\s+/g, ' ').trim()}`.slice(0, 500);
  lines = [...lines, one].slice(-MAX);
  try {
    localStorage.setItem(KEY, JSON.stringify(lines));
  } catch {
    /* storage full or blocked: memory only */
  }
}

export function clearProblems(): void {
  lines = [];
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}

let installed = false;
/** Starts listening once per window. */
export function installDiagnostics(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '[]') as unknown;
    if (Array.isArray(saved)) lines = saved.filter((x): x is string => typeof x === 'string').slice(-MAX);
  } catch {
    /* start empty */
  }
  window.addEventListener('error', (e) => {
    const where = e.filename ? ` (${e.filename.split('/').pop()}:${e.lineno})` : '';
    noteProblem(`Error: ${e.message || 'unknown'}${where}`);
  });
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason as { message?: unknown } | undefined;
    noteProblem(`Unhandled promise: ${typeof r?.message === 'string' ? r.message : String(e.reason)}`);
  });
  // A timer that should fire every second; a long gap means the window's main thread was blocked.
  let last = Date.now();
  setInterval(() => {
    const now = Date.now();
    const gap = now - last;
    last = now;
    if (gap > FREEZE_MS && document.visibilityState === 'visible') noteProblem(`The window did not respond for ${(gap / 1000).toFixed(1)} s`);
  }, 1000);
}
