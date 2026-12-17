// Settings > Appearance: pick a background image and how strongly it shows through.
import { useRef, useState } from 'react';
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
export function UpdateCheck({ auto, onAuto }: { auto?: boolean; onAuto?: (v: boolean) => void } = {}) {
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
      <p className="settings-hint">Asks GitHub for the latest release of Orbyte, when you press the button (or once a day if the box above is ticked). Install downloads this computer's installer from that release, asks you once more, then starts it and closes Orbyte.</p>
    </fieldset>
  );
}
