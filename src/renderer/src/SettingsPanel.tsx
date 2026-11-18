import { Icon } from './icons';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { ACCENTS, THEMES } from '../../shared/schemas/app';
import type { GithubState } from '../../shared/schemas/github';
import type { AppStore } from './store';

export const SETTINGS_PANEL_ID = 'settings-panel';

interface Props {
  useStore: AppStore;
  onClose: () => void;
  /** The button that opened the panel; focus returns there on close. */
  triggerRef: RefObject<HTMLButtonElement | null>;
}

function GithubAccount() {
  const [gh, setGh] = useState<GithubState | null>(null);
  const [err, setErr] = useState('');
  const call = async (fn: 'status' | 'signIn' | 'cancelSignIn' | 'signOut') => {
    const r = await window.orbyte.github[fn]();
    if (r.ok) (setGh(r.data), setErr(''));
    else setErr(r.message);
  };
  useEffect(() => {
    void call('status');
  }, []);
  useEffect(() => {
    if (gh?.phase !== 'pending') return;
    const t = setInterval(() => void call('status'), 2000);
    return () => clearInterval(t);
  }, [gh?.phase]);
  return (
    <fieldset>
      <legend>GitHub</legend>
      {gh?.phase === 'signedIn' ? (
        <p>
          Signed in as <strong>{gh.login ?? 'GitHub user'}</strong>{' '}
          <Button variant="ghost" label="Sign out" onClick={() => void call('signOut')} />
        </p>
      ) : gh?.phase === 'pending' ? (
        <p role="status">
          Enter code <strong className="mono">{gh.userCode}</strong> on github.com/login/device (opened in your browser). Waiting for approval…{' '}
          <Button variant="ghost" label="Cancel" onClick={() => void call('cancelSignIn')} />
        </p>
      ) : (
        <p>
          <Button label="Sign in with GitHub" isDisabled={gh !== null && !gh.configured} onClick={() => void call('signIn')} />
          {gh && !gh.configured && <span className="small"> Set ORBYTE_GITHUB_CLIENT_ID to enable sign-in.</span>}
        </p>
      )}
      {(gh?.error || err) && (
        <p className="error" role="alert">
          {gh?.error || err}
        </p>
      )}
    </fieldset>
  );
}

export function SettingsPanel({ useStore, onClose, triggerRef }: Props) {
  const settings = useStore((s) => s.settings);
  const error = useStore((s) => s.error);
  const update = useStore((s) => s.update);
  const panelRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const trigger = triggerRef.current;
    panelRef.current?.querySelector<HTMLInputElement>('input:checked')?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'Tab') {
        const els = [...(panelRef.current?.querySelectorAll<HTMLElement>('input:checked, button, [href]') ?? [])];
        if (!els.length) return;
        const first = els[0]!;
        const last = els[els.length - 1]!;
        if (e.shiftKey && document.activeElement === first) (e.preventDefault(), last.focus());
        else if (!e.shiftKey && document.activeElement === last) (e.preventDefault(), first.focus());
      }
    };
    const onPointer = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!panelRef.current?.contains(t) && !trigger?.contains(t)) onClose();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointer);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointer);
      trigger?.focus();
    };
  }, [onClose, triggerRef]);

  return (
    <>
      <div className="settings-scrim" aria-hidden="true" />
      <section ref={panelRef} id={SETTINGS_PANEL_ID} className="settings" role="dialog" aria-modal="true" aria-labelledby="settings-title">
        <aside className="settings-side">
          <h2 id="settings-title">Settings</h2>
          <ul className="settings-nav" aria-label="Settings sections">
            <li>
              <button type="button" aria-current="true">
                Appearance
              </button>
            </li>
          </ul>
        </aside>
        <div className="settings-main">
          <h3 className="settings-section">
            <Icon name="palette" /> Appearance
          </h3>
          <fieldset>
            <legend>Theme</legend>
            <div className="options segmented">
              {THEMES.map((t) => (
                <label key={t} className="option">
                  <input type="radio" name="theme" value={t} checked={settings.theme === t} onChange={() => void update({ theme: t })} />
                  <span>{t}</span>
                </label>
              ))}
            </div>
          </fieldset>
          <fieldset>
            <legend>Accent</legend>
            <div className="options swatches">
              {ACCENTS.map((a) => (
                <label key={a} className="option">
                  <input type="radio" name="accent" value={a} checked={settings.accent === a} onChange={() => void update({ accent: a })} />
                  <span data-swatch={a} title={a}>
                    <span className="visually-hidden">{a}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          <h3 className="settings-section">Project memory</h3>
          <fieldset>
            <legend>Automatic memory drafts</legend>
            <label className="option">
              <input type="checkbox" checked={settings.autoDraft} onChange={(e) => void update({ autoDraft: e.target.checked })} />
              <span>After a run that changed files, ask the model to draft a STATE.md update (uses one turn of your CLI quota, at most every 30 minutes). You still review it before anything is saved.</span>
            </label>
          </fieldset>
          <h3 className="settings-section">Accounts</h3>
          <GithubAccount />
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <Button variant="ghost" className="settings-close" label="Close" onClick={onClose} />
        </div>
      </section>
    </>
  );
}
