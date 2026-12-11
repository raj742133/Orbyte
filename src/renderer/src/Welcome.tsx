// Welcome card, shown in the Assistant while no folder is open: open a folder, whether Claude Code (and Antigravity, git)
// are installed, and what Claude gets from Orbyte (board tools and the preview) without any setup.
import { Icon } from './icons';
import { AgentSetup } from './AgentSetup';
import { gitSetup, useToolStatus } from './tool-status';
import { OPEN_ONBOARDING_EVENT } from './Onboarding';
import { useProjects } from './projects-context';
import { SHORTCUT_HELP } from './app-shortcuts';

export function Welcome({ onBoard }: { onBoard?: () => void }) {
  const projects = useProjects();
  const tools = useToolStatus();
  const git = gitSetup(tools);
  return (
    <div className="welcome" aria-label="Welcome">
      <span className="asst-empty-icon" aria-hidden="true">
        <Icon name="logo" />
      </span>
      <p className="asst-empty-title">Welcome to Orbyte</p>
      <p className="muted">Open a project folder to start. Each folder gets its own chats, terminal, browser and notes.</p>
      <button type="button" className="btn primary welcome-open" onClick={() => void projects?.add()}>
        <Icon name="folder" /> Choose a project folder…
      </button>
      <AgentSetup />
      <ul className="welcome-list" aria-label="Setup">
        <li className="welcome-row" data-ok={git.state === 'checking' ? undefined : String(git.state === 'ready')} data-testid="welcome-git">
          <Icon name={git.state === 'ready' ? 'circleCheck' : 'circleAlert'} />
          <span className="welcome-label">git</span>
          <span className="small muted">
            {git.text}
            {git.fixes.map((f) => (
              <code key={f} className="welcome-fix">{f}</code>
            ))}
          </span>
        </li>
        <li className="welcome-row" data-ok="true">
          <Icon name="board" />
          <span className="welcome-label">Board tools</span>
          <span className="small muted">
            Connected for chats you run here: Claude can list, read and add to your boards (adding asks you first).
            {onBoard ? (
              <>
                {' '}
                <button type="button" className="link-btn" onClick={onBoard}>Open Board</button>
              </>
            ) : null}
          </span>
        </li>
      </ul>
      <button type="button" className="link-btn small welcome-tour" onClick={() => window.dispatchEvent(new Event(OPEN_ONBOARDING_EVENT))}>Take the quick tour</button>
      <details className="welcome-keys">
        <summary className="small">Keyboard shortcuts</summary>
        <dl>
          {SHORTCUT_HELP.map(([k, d]) => (
            <div key={k}>
              <dt><kbd>{k}</kbd></dt>
              <dd className="small">{d}</dd>
            </div>
          ))}
        </dl>
      </details>
    </div>
  );
}
