// Which agent CLIs are installed and signed in (app:toolStatus), shared by every onboarding surface: first run, Welcome,
// the Assistant's connect cards and send path, Settings → Agents, Missions and the Auto route. One cached copy for the
// window; "Check again" refreshes it. Display only: nothing here installs or signs in.
import { useSyncExternalStore } from 'react';
import type { OrbyteBridge } from '../../shared/ipc/api';

export interface CliStatus {
  installed: boolean;
  version: string | null;
  signedIn: boolean | null;
}
export interface ToolStatus {
  claude: CliStatus;
  agy: CliStatus;
  /** userName / userEmail: configured or not (never the values); undefined/null = unknown. */
  git: { installed: boolean; version: string | null; userName?: boolean | null; userEmail?: boolean | null };
}
export type AgentCli = 'claude' | 'agy';

/**
 * Pure: the git row of the setup checks. Commits need git and a user.name and user.email; each problem comes with the
 * command to fix it, shown to copy. Orbyte never runs these (no installs, no config writes, no network).
 */
export function gitSetup(t: ToolStatus | null): { state: 'checking' | 'missing' | 'identity' | 'ready'; text: string; fixes: string[] } {
  if (!t) return { state: 'checking', text: 'Checking…', fixes: [] };
  if (!t.git.installed) return { state: 'missing', text: 'Not found. Install git for Changes & Git (git-scm.com, or winget install --id Git.Git on Windows), then check again.', fixes: [] };
  const v = t.git.version ? ` · v${t.git.version}` : '';
  const fixes = [
    ...(t.git.userName === false ? ['git config --global user.name "Your Name"'] : []),
    ...(t.git.userEmail === false ? ['git config --global user.email "you@example.com"'] : []),
  ];
  if (fixes.length) {
    const missing = [t.git.userName === false ? 'user.name' : null, t.git.userEmail === false ? 'user.email' : null].filter(Boolean).join(' and ');
    return { state: 'identity', text: `Installed${v}, but ${missing} ${fixes.length > 1 ? 'are' : 'is'} not set, so commits will fail. Run in a terminal:`, fixes };
  }
  return { state: 'ready', text: `Installed${v}${t.git.userName && t.git.userEmail ? ' · commit name and email set' : ''}`, fixes: [] };
}

/**
 * Official install commands, checked on 2026-12-08 against code.claude.com/docs/en/setup and
 * antigravity.google/docs/cli. Shown to copy; Orbyte never runs them.
 */
export const INSTALL: Record<AgentCli, { name: string; docs: string; commands: { os: string; cmd: string }[]; signIn: string; signInNote: string }> = {
  claude: {
    name: 'Claude Code',
    docs: 'https://code.claude.com/docs/en/setup',
    commands: [
      { os: 'Windows (PowerShell)', cmd: 'irm https://claude.ai/install.ps1 | iex' },
      { os: 'macOS / Linux', cmd: 'curl -fsSL https://claude.ai/install.sh | bash' },
      { os: 'npm (Node.js 22+)', cmd: 'npm install -g @anthropic-ai/claude-code@latest' },
    ],
    signIn: 'claude auth login',
    signInNote: 'Signs in through your browser with your Anthropic account.',
  },
  agy: {
    name: 'Antigravity CLI',
    docs: 'https://antigravity.google/docs/cli',
    commands: [
      { os: 'Windows (PowerShell)', cmd: 'irm https://antigravity.google/cli/install.ps1 | iex' },
      { os: 'macOS / Linux', cmd: 'curl -fsSL https://antigravity.google/cli/install.sh | bash' },
    ],
    signIn: 'agy',
    signInNote: 'Starts agy; choose Google sign-in or a Google Cloud project when it asks.',
  },
};

/** Pure: one CLI's state for display. */
export type CliState = 'checking' | 'missing' | 'signed-out' | 'ready' | 'unknown';
export function cliState(s: CliStatus | undefined | null): CliState {
  if (!s) return 'checking';
  if (!s.installed) return 'missing';
  if (s.signedIn === false) return 'signed-out';
  return s.signedIn ? 'ready' : 'unknown';
}
export const STATE_LABEL: Record<CliState, string> = {
  checking: 'Checking…',
  missing: 'Not installed',
  'signed-out': 'Installed, not signed in',
  ready: 'Installed, signed in',
  unknown: 'Installed',
};

/** Pure: can this CLI run a chat turn right now (as far as Orbyte can tell)? Unknown sign-in is given the benefit of the doubt. */
export const usable = (s: CliStatus | undefined | null): boolean => !!s?.installed && s.signedIn !== false;

/**
 * Pure: the Auto route (frontend turns → Antigravity) needs both agents. With Antigravity unusable every turn stays on
 * Claude Code (a note says so); with Claude Code unusable Auto is off.
 */
export function autoRouteState(t: ToolStatus | null): { allowed: boolean; fallback: boolean; note: string | null } {
  if (!t) return { allowed: true, fallback: false, note: null };
  if (!usable(t.claude)) return { allowed: false, fallback: false, note: `Auto is off: Claude Code is ${t.claude.installed ? 'not signed in' : 'not installed'}.` };
  if (!usable(t.agy)) return { allowed: true, fallback: true, note: `Antigravity is ${t.agy.installed ? 'not signed in' : 'not installed'}: Auto keeps every turn on Claude Code.` };
  return { allowed: true, fallback: false, note: null };
}

const STUB_KEY = 'orbyte:e2e-tools';
let current: ToolStatus | null = null;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

function stub(): ToolStatus | null {
  // Test hook (display only): a JSON ToolStatus in localStorage replaces the real check, so specs can simulate a missing CLI.
  try {
    const raw = localStorage.getItem(STUB_KEY);
    return raw ? (JSON.parse(raw) as ToolStatus) : null;
  } catch {
    return null;
  }
}

export function refreshTools(): Promise<void> {
  if (loading) return loading;
  loading = (async () => {
    const s = stub();
    if (s) current = s;
    else {
      try {
        const r = await (globalThis as { orbyte?: Partial<OrbyteBridge> }).orbyte?.app?.toolStatus?.();
        if (r?.ok) current = r.data;
      } catch {
        /* keep the last answer */
      }
    }
    emit();
  })().finally(() => {
    loading = null;
  });
  return loading;
}

export function getTools(): ToolStatus | null {
  return current;
}
function subscribe(l: () => void): () => void {
  listeners.add(l);
  if (!current && !loading) void refreshTools();
  return () => listeners.delete(l);
}
/** Live tool status; null until the first check answers. */
export function useToolStatus(): ToolStatus | null {
  return useSyncExternalStore(subscribe, getTools, () => null);
}
export const isChecking = (): boolean => loading !== null;
/** Test hook: forget the cached answer. */
export function resetToolsForTest(t: ToolStatus | null = null): void {
  current = t;
  loading = null;
}
