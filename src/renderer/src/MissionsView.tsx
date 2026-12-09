// Missions view: Mission Control (one agent at a time, each step in its own git worktree) with Proof Mode beside it,
// so a merged step can be checked straight away. Both panels only send intent; every privileged step runs in main.
import { Icon } from './icons';
import { MissionPanel } from './MissionPanel';
import { ProofPanel } from './ProofPanel';
import type { WorkspaceStore } from './workspace-store';
import { AgentSetup } from './AgentSetup';
import { usable, useToolStatus } from './tool-status';

export function MissionsView({ useWs }: { useWs: WorkspaceStore }) {
  const root = useWs((s) => s.info?.root ?? null);
  const tools = useToolStatus();
  const claudeOk = !tools || usable(tools.claude);
  const agyOk = !tools || usable(tools.agy);
  if (!root) {
    return (
      <div className="missions-view missions-empty">
        <span className="missions-empty-icon" aria-hidden="true">
          <Icon name="rocket" />
        </span>
        <h3>Missions</h3>
        <p className="small muted">Plan multi-step agent work on a project. Each step runs in its own git worktree and waits for your review before anything is merged.</p>
        <button type="button" className="btn small primary" onClick={() => void useWs.getState().openFolder()}>
          <Icon name="folderOpen" /> Open folder…
        </button>
      </div>
    );
  }
  return (
    <div className="missions-view">
      <p className="small muted missions-intro">Write a plan, check it, start it, then review and merge each finished step. Run Proof to verify the result.</p>
      {!claudeOk ? (
        <section className="missions-setup" aria-label="Missions need Claude Code" data-testid="missions-setup">
          <p className="small"><strong>Missions plan and run steps with Claude Code.</strong> Set it up below; you can still write and check a plan meanwhile.</p>
          <AgentSetup only={['claude']} />
        </section>
      ) : !agyOk ? (
        <p className="small muted missions-note" data-testid="missions-agy-note">The Antigravity CLI is {tools?.agy.installed ? 'not signed in' : 'not installed'}, so every step runs on Claude Code (frontend routing is unavailable).</p>
      ) : null}
      <div className="missions-grid">
        <MissionPanel defaultOpen />
        <ProofPanel />
      </div>
    </div>
  );
}
