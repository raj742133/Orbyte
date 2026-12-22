// Agent setup cards: for Claude Code and the Antigravity CLI, whether each is installed (and which version), signed in or
// missing, with the official install commands to copy, the vendor's install page, Sign in and Check again. Used by the
// first-run dialog, Welcome, Settings → Agents, the Assistant's no-agent card and Missions. Display only: Orbyte never
// runs an install; Sign in types one fixed command into the project's Terminal.
import { useState } from 'react';
import { Icon } from './icons';
import { ProviderLogo } from './provider-logos';
import { requestSignIn } from './sign-in';
import { type AgentCli, cliState, INSTALL, refreshTools, STATE_LABEL, useToolStatus } from './tool-status';
import { toast } from './Toast';

const KIND: Record<AgentCli, 'claude-code' | 'agent-cli'> = { claude: 'claude-code', agy: 'agent-cli' };
const ROLE: Record<AgentCli, string> = {
  claude: 'Plans, explains and edits across the project. Required for chats, Missions and Auto.',
  agy: 'Optional. Fast frontend work with Gemini; Auto sends frontend turns to it.',
};

export function CopyCommand({ cmd, label }: { cmd: string; label?: string }) {
  return (
    <div className="setup-cmd">
      {label ? <span className="setup-cmd-os small muted">{label}</span> : null}
      <code className="setup-cmd-text">{cmd}</code>
      <button
        type="button"
        className="icon-btn ghost"
        aria-label={`Copy ${cmd}`}
        title="Copy"
        onClick={() => void navigator.clipboard?.writeText(cmd).then(() => toast('Copied.')).catch(() => toast('Could not copy. Select the text instead.', 'error'))}
      >
        <Icon name="copy" />
      </button>
    </div>
  );
}

export function CheckAgain({ small = true }: { small?: boolean }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className={small ? 'btn small' : 'btn'}
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void refreshTools().finally(() => setBusy(false));
      }}
    >
      <Icon name="refresh" /> {busy ? 'Checking…' : 'Check again'}
    </button>
  );
}

/** One CLI. `onSignIn` runs after a sign-in request was handed to the Terminal. */
export function AgentSetupCard({ cli, onSignIn }: { cli: AgentCli; onSignIn?: () => void }) {
  const tools = useToolStatus();
  const s = tools?.[cli];
  const state = cliState(s);
  const info = INSTALL[cli];
  return (
    <li className="setup-card" data-state={state} aria-label={`${info.name}: ${STATE_LABEL[state]}`}>
      <div className="setup-head">
        <ProviderLogo kind={KIND[cli]} size="lg" />
        <span className="setup-name">
          <strong>{info.name}</strong>
          <span className="small muted">{ROLE[cli]}</span>
        </span>
        <span className="setup-pill" data-state={state} data-testid={`setup-state-${cli}`}>
          <span className="dot" aria-hidden="true" />
          {STATE_LABEL[state]}
          {s?.installed && s.version ? <span className="setup-ver">v{s.version}</span> : null}
        </span>
      </div>
      {state === 'missing' ? (
        <div className="setup-body">
          <p className="small">Install it with the official command for your system, then press Check again:</p>
          {info.commands.map((c) => (
            <CopyCommand key={c.cmd} cmd={c.cmd} label={c.os} />
          ))}
          <p className="small muted">
            Orbyte does not run installers.{' '}
            <button type="button" className="link-btn" onClick={() => void window.orbyte?.app?.openDocs?.({ page: cli === 'claude' ? 'claude-setup' : 'agy-cli' })}>
              Official install guide
            </button>
          </p>
        </div>
      ) : state === 'signed-out' || state === 'unknown' ? (
        <div className="setup-body">
          <p className="small">
            {state === 'signed-out' ? 'Installed but not signed in. ' : 'Installed. If it is not signed in yet: '}
            {info.signInNote} Sign in opens the Terminal and runs <code>{info.signIn}</code>.
          </p>
        </div>
      ) : null}
      <div className="setup-actions">
        {s?.installed && state !== 'ready' ? (
          <button
            type="button"
            className={state === 'signed-out' ? 'btn small primary' : 'btn small'}
            onClick={() => {
              if (requestSignIn(cli === 'claude' ? 'claude auth login' : 'agy')) onSignIn?.();
            }}
          >
            <Icon name="terminal" /> Sign in
          </button>
        ) : null}
        <CheckAgain />
      </div>
    </li>
  );
}

export function AgentSetup({ only, onSignIn }: { only?: AgentCli[]; onSignIn?: () => void }) {
  const list: AgentCli[] = only ?? ['claude', 'agy'];
  return (
    <ul className="setup-cards" aria-label="Agent setup">
      {list.map((c) => (
        <AgentSetupCard key={c} cli={c} {...(onSignIn ? { onSignIn } : {})} />
      ))}
    </ul>
  );
}
