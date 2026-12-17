// Settings > Appearance: pick a background image and how strongly it shows through.
import { useRef, useState } from 'react';
import { clearProblems, recentProblems } from './diagnostics';
import { clearBackground, getBackground, getTranslucent, setTranslucent, MAX_STRENGTH, MIN_STRENGTH, setBackgroundFile, setBackgroundStrength } from './appearance';

export function BackgroundPicker() {
  const [bg, setBg] = useState(getBackground);
  const [err, setErr] = useState('');
  const file = useRef<HTMLInputElement>(null);
  const refresh = () => setBg(getBackground());
  return (
    <fieldset>
      <legend>Background image</legend>
      <div className="bg-row">
        {bg.image ? <span className="bg-thumb" style={{ backgroundImage: `url("${bg.image}")` }} aria-hidden="true" /> : null}
        <input ref={file} type="file" accept="image/*" hidden aria-label="Background image file" onChange={async (e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (!f) return;
          const m = await setBackgroundFile(f);
          setErr(m ?? '');
          refresh();
        }} />
        <button type="button" className="btn small" onClick={() => file.current?.click()}>{bg.image ? 'Change image…' : 'Choose image…'}</button>
        {bg.image ? (
          <>
            <label className="small">
              Strength{' '}
              <input type="range" aria-label="Background strength" min={MIN_STRENGTH} max={MAX_STRENGTH} value={bg.strength} onChange={(e) => { setBackgroundStrength(Number(e.target.value)); refresh(); }} />
            </label>
            <button type="button" className="btn small ghost" onClick={() => { clearBackground(); refresh(); }}>Remove</button>
          </>
        ) : null}
      </div>
      {err ? <p className="small proof-error" role="alert">{err}</p> : null}
      <p className="settings-hint">Shown faintly behind everything. Kept on this computer only.</p>
    </fieldset>
  );
}

export function TranslucentToggle() {
  const [on, setOn] = useState(getTranslucent);
  const [note, setNote] = useState('');
  return (
    <fieldset>
      <legend>See-through window</legend>
      <label className="option-row">
        <input type="checkbox" checked={on} onChange={async (e) => {
          const want = e.target.checked;
          setOn(want);
          const ok = await setTranslucent(want);
          setNote(ok ? '' : 'This system does not support a see-through window (needs Windows 11 or macOS).');
        }} />
        <span>Let the desktop blur through the window</span>
      </label>
      {note ? <p className="small muted" role="status">{note}</p> : null}
    </fieldset>
  );
}

type Update = { current: string; latest: string | null; newer: boolean; url: string | null; note: string | null };
/** Settings > Report a problem: a redacted report the user reads, copies and attaches to an issue themselves. */
export function ProblemReport() {
  const [text, setText] = useState('');
  const [note, setNote] = useState('');
  const make = async () => {
    setNote('');
    const r = await window.orbyte.app.diagnostics({ renderer: recentProblems().map((l) => l.slice(0, 2000)) });
    if (r.ok) setText(r.data.text);
    else setNote(r.message);
  };
  return (
    <fieldset>
      <legend>Report a problem</legend>
      <div className="bg-row">
        <button type="button" className="btn small" onClick={() => void make()}>Make a report</button>
        {text ? (
          <>
            <button type="button" className="btn small" onClick={() => void navigator.clipboard.writeText(text).then(() => setNote('Copied. Paste it into a new issue.'), () => setNote('Could not copy; select the text and copy it.'))}>Copy</button>
            <button type="button" className="btn small ghost" onClick={() => void window.orbyte.github.openUrl({ url: 'https://github.com/raj742133/Orbyte/issues/new' }).then((r) => r.ok || setNote(r.message))}>Open a new issue</button>
            <button type="button" className="btn small ghost" onClick={() => (clearProblems(), setText(''), setNote('Cleared the window\'s error list.'))}>Clear</button>
          </>
        ) : null}
      </div>
      {text ? <textarea className="diag-report" aria-label="Problem report" readOnly value={text} rows={10} spellCheck={false} /> : null}
      {note ? <p className="small muted" role="status">{note}</p> : null}
      <p className="settings-hint">Version, Windows, your settings (without account details), the last crashes and the window's recent errors and freezes. Tokens and keys are removed. Nothing is sent: you read it, copy it and decide where it goes.</p>
    </fieldset>
  );
}

export function UpdateCheck({ auto, onAuto, download, onDownload }: { auto?: boolean; onAuto?: (v: boolean) => void; download?: boolean; onDownload?: (v: boolean) => void } = {}) {
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<Update | null>(null);
  const [err, setErr] = useState('');
  const [installing, setInstalling] = useState(false);
  const [installNote, setInstallNote] = useState('');
  return (
    <fieldset>
      <legend>Updates</legend>
      <div className="bg-row">
        <button type="button" className="btn small" disabled={busy} onClick={async () => {
          setBusy(true);
          setErr('');
          const r = await window.orbyte.app.checkUpdate();
          setBusy(false);
          if (r.ok) setRes(r.data);
          else setErr(r.message);
        }}>{busy ? 'Checking…' : 'Check for updates'}</button>
        {res ? <span className="small" role="status">{res.newer ? `Version ${res.latest} is available (you have ${res.current}).` : res.note}</span> : null}
      </div>
      {res?.newer ? (
        <div className="bg-row">
          <button type="button" className="btn small primary" disabled={installing} onClick={async () => {
            setInstalling(true);
            setErr('');
            const r = await window.orbyte.app.installUpdate();
            setInstalling(false);
            if (r.ok) setInstallNote(r.data.note);
            else setErr(r.message);
          }}>{installing ? 'Downloading…' : `Install ${res.latest}`}</button>
          {installNote ? <span className="small" role="status">{installNote}</span> : null}
        </div>
      ) : null}
      {res?.newer && res.url ? <p className="small muted">Release notes: <code>{res.url}</code></p> : null}
      {err ? <p className="small proof-error" role="alert">{err}</p> : null}
      {onAuto ? (
        <label className="settings-row switch-row">
          <span className="settings-row-text">
            <strong>Check for updates at start</strong>
            <span className="settings-hint">Once a day when Orbyte starts. A newer version shows a badge in the title bar; it never installs on its own.</span>
          </span>
          <input type="checkbox" role="switch" className="switch" aria-label="Check for updates at start" checked={!!auto} onChange={(e) => onAuto(e.target.checked)} />
        </label>
      ) : null}
      {onDownload ? (
        <label className="settings-row switch-row">
          <span className="settings-row-text">
            <strong>Download updates in the background</strong>
            <span className="settings-hint">When a newer version is out, Orbyte downloads its installer from GitHub, checks it against the SHA-256 GitHub publishes, and installs it quietly when you close Orbyte. The next start is the new version. Off by default.</span>
          </span>
          <input type="checkbox" role="switch" className="switch" aria-label="Download updates in the background" checked={!!download} onChange={(e) => onDownload(e.target.checked)} />
        </label>
      ) : null}
      <p className="settings-hint">Asks GitHub for the latest release of Orbyte, when you press the button (or once a day if the box above is ticked). Install downloads this computer's installer from that release, asks you once more, then starts it and closes Orbyte.</p>
    </fieldset>
  );
}
