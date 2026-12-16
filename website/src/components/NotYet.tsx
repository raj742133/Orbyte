// What is missing today, in a React Bits SpotlightCard.
import SpotlightCard from '../rb/SpotlightCard';

const rows: [string, string][] = [
  ['Code signing', 'The installer is not signed, so Windows SmartScreen asks before it runs.'],
  ['Windows only', 'No macOS or Linux builds for now.'],
  ['More providers', 'Claude Code and Antigravity work today. Codex and Hugging Face are planned.'],
  ['Background updates', 'Updates are checked only when you press “Check for updates”.'],
];

export default function NotYet() {
  return (
    <SpotlightCard theme="light" spotlightColor="#ffb27a" intensity={0.5} className="notyet">
      <h3>Not there yet</h3>
      <dl>
        {rows.map(([t, d]) => (
          <div key={t}>
            <dt>{t}</dt>
            <dd>{d}</dd>
          </div>
        ))}
      </dl>
    </SpotlightCard>
  );
}
