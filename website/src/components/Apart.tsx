// What Orbyte adds for working with agents, beyond an editor. Facts from the README and the features page only.
import SpotlightCard from '../rb/SpotlightCard';

const items: [string, string][] = [
  ['Every run on the record', 'Flight Recorder keeps a timeline of what an agent read, proposed, had approved and ran, with secrets redacted.'],
  ['Missions in their own worktree', 'A multi-step job where each step is a recorded agent run in a separate Git worktree, apart from your checkout.'],
  ['Proof, not a promise', 'Proof Mode runs the project’s checks and marks a change passed, failed, skipped or unverified, with the evidence.'],
  ['Auto, with an undo', 'Auto is opt-in for each run and bounded by time and tool calls. Afterwards, “Undo this run” puts it back.'],
  ['Skills you review first', 'Agent Skills from GitHub are inspected without running anything, installed switched off, and can never grant themselves permissions.'],
  ['Memory you approve', 'Decisions and facts you approve are stored with the project and handed to every run.'],
  ['Chats that branch', '“Fork from here” on any answer starts a new chat from that point; a side chat answers a quick question without derailing the main one.'],
  ['A real Chrome, streamed in', 'Live Chrome runs in the background with your mouse and keys passed through, for pages that need a full browser.'],
];

export default function Apart() {
  return (
    <div className="apart">
      <h3 className="apart-title">Built around agents, not bolted on</h3>
      <p className="apart-sub">Beyond the editor, terminal and Git: the parts that exist because an agent is doing the typing.</p>
      <ul className="apart-grid">
        {items.map(([t, d]) => (
          <li key={t}>
            <SpotlightCard theme="light" spotlightColor="#ffb27a" intensity={0.4} className="apart-card">
              <h4>{t}</h4>
              <p>{d}</p>
            </SpotlightCard>
          </li>
        ))}
      </ul>
    </div>
  );
}
