// Settings > Agents: the browser testing tools (Playwright + Chrome DevTools) that ship with Orbyte. Claude Code gets them
// automatically on testing turns; Antigravity needs them added to its own MCP settings, which only this switch does.
import { useEffect, useState } from 'react';

type Status = { available: boolean; enabled: boolean };

export function TestingTools() {
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void window.orbyte?.testing?.agyStatus().then((r) => r.ok && setStatus(r.data));
  }, []);
  const set = async (enabled: boolean) => {
    setBusy(true);
    setError(null);
    const r = await window.orbyte.testing.agySet({ enabled });
    setBusy(false);
    if (r.ok) setStatus(r.data);
    else setError(r.message);
  };
  return (
    <div className="settings-testing" data-testid="settings-testing">
      <p className="settings-hint">
        Browser testing (Playwright and Chrome DevTools) is built in. When you ask Claude Code to test something, it opens your pages in a separate, hidden Chrome with an empty profile and reports what it found; screenshots appear under Proof. The tools run on the Node.js installed on this computer.
      </p>
      <label className="settings-row switch-row">
        <span className="settings-row-text">
          <strong>Testing tools in Antigravity</strong>
          <span className="settings-hint">
            {status && !status.available
              ? 'Antigravity (agy) is not installed.'
              : 'Adds the same two tools to Antigravity’s own MCP settings, so they are also there when you use agy outside Orbyte. Turn off to remove them.'}
          </span>
        </span>
        <input
          type="checkbox"
          role="switch"
          className="switch"
          aria-label="Testing tools in Antigravity"
          checked={!!status?.enabled}
          disabled={busy || !status?.available}
          onChange={(e) => void set(e.target.checked)}
        />
      </label>
      {error ? <p className="small proof-error" role="alert">{error}</p> : null}
    </div>
  );
}
