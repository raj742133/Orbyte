import { Icon } from './icons';
import { DEFAULT_EDITOR, type EditorSettings } from '../../shared/schemas/app';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { BackgroundPicker, ProblemReport, TranslucentToggle, UpdateCheck } from './BackgroundPicker';
import { Button } from '@astryxdesign/core/Button';
import { PalettePicker } from './PalettePicker';
import { ACCENTS, THEMES, VoiceKey } from '../../shared/schemas/app';
import { specFromEvent } from './voice-hold';
import type { GithubState } from '../../shared/schemas/github';
import type { AppStore } from './store';
import { AgentSetup } from './AgentSetup';
import { TestingTools } from './TestingTools';
import { StorageSettings } from './StorageSettings';
import { OPEN_ONBOARDING_EVENT } from './Onboarding';

export const SETTINGS_PANEL_ID = 'settings-panel';
const SECTIONS = [
  ['appearance', 'Appearance'],
  ['agents', 'Agents'],
  ['memory', 'Project memory'],
  ['editor', 'Editor'],
  ['scm', 'Source control'],
  ['claude', 'Claude Code'],
  ['voice', 'Voice commands'],
  ['accounts', 'Accounts'],
  ['storage', 'Storage'],
] as const;

/** Click, then press a chord: the new hold-to-talk shortcut. Esc or leaving the button keeps the old one. */
function VoiceKeyRecorder({ value, disabled, onChange }: { value: string; disabled: boolean; onChange: (k: string) => void }) {
  const [rec, setRec] = useState(false);
  return (
    <button
      type="button"
      className="btn small voice-key"
      aria-label={`Hold-to-talk shortcut: ${value}${rec ? '. Press the new keys' : ''}`}
      aria-pressed={rec}
      disabled={disabled}
      onClick={() => setRec(true)}
      onBlur={() => setRec(false)}
      onKeyDown={(e) => {
        if (!rec) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.key === 'Escape') return setRec(false);
        const k = specFromEvent(e);
        if (k && VoiceKey.safeParse(k).success) {
          onChange(k);
          setRec(false);
        }
      }}
    >
      <kbd>{rec ? 'Press keys…' : value}</kbd>
    </button>
  );
}

interface Props {
  useStore: AppStore;
  onClose: () => void;
  /** The button that opened the panel; focus returns there on close. */
  triggerRef: RefObject<HTMLButtonElement | null>;
}

function GithubAccount({ clientId, onClientId }: { clientId: string; onClientId: (v: string) => Promise<void> }) {
  const [draft, setDraft] = useState(clientId);
  const [gh, setGh] = useState<GithubState | null>(null);
  const [err, setErr] = useState('');
  const idRef = useRef<HTMLInputElement>(null);
  // The button stays enabled: without a client ID it points you at the field that unlocks sign-in.
  const signIn = () => {
    if (gh !== null && !gh.configured) return idRef.current?.focus();
    void call('signIn');
  };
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
    <div className="settings-row gh-account">
      <div className="settings-row-text">
        <strong>GitHub</strong>
        <span className="settings-hint">Publish, push, pull and open pull requests from the Source Control panel.</span>
      </div>
      {gh?.phase === 'signedIn' ? (
        <div className="gh-status">
          <span className="gh-avatar" aria-hidden="true">
            {(gh.login ?? 'G').slice(0, 1).toUpperCase()}
          </span>
          <span>
            Signed in as <strong>{gh.login ?? 'GitHub user'}</strong>
          </span>
          <Button variant="ghost" label="Sign out" onClick={() => void call('signOut')} />
        </div>
      ) : gh?.phase === 'pending' ? (
        <div className="gh-status gh-pending" role="status">
          <span className="gh-code mono">{gh.userCode}</span>
          <span className="settings-hint">Enter this code at github.com/login/device (opened in your browser). Waiting for approval…</span>
          <Button variant="ghost" label="Cancel" onClick={() => void call('cancelSignIn')} />
        </div>
      ) : (
        <div className="gh-status">
          <Button label="Sign in with GitHub" onClick={signIn} />
          {gh && !gh.configured && <span className="settings-hint">Enter your GitHub OAuth App client ID below to enable sign-in.</span>}
        </div>
      )}
      <label className="gh-clientid">
        <span className="settings-hint">OAuth App client ID (public, not a secret; used for sign-in only)</span>
        <input
          className="scm-message mono"
          ref={idRef}
          aria-label="GitHub OAuth client ID"
          placeholder="Ov23li…"
          value={draft}
          spellCheck={false}
          onChange={(e) => setDraft(e.target.value.trim())}
          onBlur={() => draft !== clientId && void onClientId(draft).then(() => call('status'))}
        />
      </label>
      {(gh?.error || err) && (
        <p className="error" role="alert">
          {gh?.error || err}
        </p>
      )}
    </div>
  );
}

export function SettingsPanel({ useStore, onClose, triggerRef }: Props) {
  const settings = useStore((s) => s.settings);
  const ed = { ...DEFAULT_EDITOR, ...settings.editor };
  const setEd = (patch: Partial<EditorSettings>) => update({ editor: { ...ed, ...patch } });
  const error = useStore((s) => s.error);
  const update = useStore((s) => s.update);
  const panelRef = useRef<HTMLElement>(null);
  const [active, setActive] = useState<string>('appearance');
  const go = (id: string) => {
    setActive(id);
    panelRef.current?.querySelector(`#settings-${id}`)?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
  };

  useEffect(() => {
    const trigger = triggerRef.current;
    panelRef.current?.querySelector<HTMLInputElement>('input:checked')?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'Tab') {
        const els = [...(panelRef.current?.querySelectorAll<HTMLElement>('input:not([type=radio]), input[type=radio]:checked, select, textarea, button, [href]') ?? [])].filter((el) => !(el as HTMLButtonElement).disabled && el.offsetParent !== null);
        if (!els.length) return;
        const first = els[0]!;
        const last = els[els.length - 1]!;
        if (e.shiftKey && document.activeElement === first) (e.preventDefault(), last.focus());
        else if (!e.shiftKey && document.activeElement === last) (e.preventDefault(), first.focus());
      }
    };
    const onPointer = (e: PointerEvent) => {
      const t = e.target as Node;
      // A confirm dialog opened from inside Settings (e.g. Storage) is not an outside click.
      if ((t as Element).closest?.('[role=dialog], [role=alertdialog]') && !panelRef.current?.contains(t)) return;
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
            {SECTIONS.map(([id, label]) => (
              <li key={id}>
                <button type="button" aria-current={active === id ? 'true' : undefined} onClick={() => go(id)}>
                  {label}
                </button>
              </li>
            ))}
          </ul>
        </aside>
        <div className="settings-main">
          <section className="settings-card" id="settings-appearance">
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
            <legend>Colour theme</legend>
            <PalettePicker name="palette" theme={settings.theme} />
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
          <BackgroundPicker />
          <TranslucentToggle />
          <UpdateCheck auto={settings.updateCheck} onAuto={(v) => void useStore.getState().update({ updateCheck: v })} download={settings.updateDownload} onDownload={(v) => void useStore.getState().update({ updateDownload: v })} />
          <ProblemReport />
          </section>
          <section className="settings-card" id="settings-agents">
          <h3 className="settings-section">
            <Icon name="bot" /> Agents
          </h3>
          <p className="settings-hint">Orbyte runs the Claude Code and Antigravity CLIs installed on this computer, with their own sign-in. It never installs them and never reads that sign-in.</p>
          <AgentSetup />
          <TestingTools />
          <button type="button" className="btn small settings-tour" onClick={() => { onClose(); window.dispatchEvent(new Event(OPEN_ONBOARDING_EVENT)); }}>
            <Icon name="sparkles" /> Open the welcome tour
          </button>
          </section>
          <section className="settings-card" id="settings-memory">
          <h3 className="settings-section">
            <Icon name="sparkles" /> Project memory
          </h3>
          <label className="settings-row switch-row">
            <span className="settings-row-text">
              <strong>Automatic memory drafts</strong>
              <span className="settings-hint">After a run that changed files, ask the model to draft a STATE.md update (uses one turn of your CLI quota, at most every 30 minutes). You still review it before anything is saved.</span>
            </span>
            <input type="checkbox" role="switch" className="switch" checked={settings.autoDraft} onChange={(e) => void update({ autoDraft: e.target.checked })} />
          </label>
          </section>
          <section className="settings-card" id="settings-editor">
          <h3 className="settings-section">
            <Icon name="fileCode" /> Editor
          </h3>
          <label className="settings-row switch-row">
            <span className="settings-row-text">
              <strong>Auto-save</strong>
              <span className="settings-hint">Saves the file you are editing on its own. A file that changed on disk is never auto-saved over.</span>
            </span>
            <select aria-label="Auto-save" value={ed.autoSave} onChange={(e) => void setEd({ autoSave: e.target.value as typeof ed.autoSave })}>
              <option value="off">Off</option>
              <option value="afterDelay">After a short pause</option>
              <option value="onFocusChange">When the editor loses focus</option>
            </select>
          </label>
          <label className="settings-row switch-row">
            <span className="settings-row-text">
              <strong>Font size</strong>
              <span className="settings-hint">Ctrl+mouse wheel also zooms the editor for this session.</span>
            </span>
            <input type="number" aria-label="Editor font size" min={9} max={32} value={ed.fontSize} onChange={(e) => { const n = Number(e.target.value); if (Number.isInteger(n) && n >= 9 && n <= 32) void setEd({ fontSize: n }); }} />
          </label>
          <label className="settings-row switch-row">
            <span className="settings-row-text">
              <strong>Tab size</strong>
            </span>
            <select aria-label="Tab size" value={ed.tabSize} onChange={(e) => void setEd({ tabSize: Number(e.target.value) as 2 | 4 | 8 })}>
              <option value={2}>2 spaces</option>
              <option value={4}>4 spaces</option>
              <option value={8}>8 spaces</option>
            </select>
          </label>
          {(
            [
              ['wordWrap', 'Word wrap', 'Long lines wrap at the window edge (Alt+Z toggles it).'],
              ['minimap', 'Minimap', 'A zoomed-out map of the file beside the scrollbar.'],
              ['stickyScroll', 'Sticky scroll', 'The enclosing function or block stays pinned at the top while you scroll.'],
            ] as const
          ).map(([key, title, hint]) => (
            <label key={key} className="settings-row switch-row">
              <span className="settings-row-text">
                <strong>{title}</strong>
                <span className="settings-hint">{hint}</span>
              </span>
              <input type="checkbox" role="switch" className="switch" aria-label={title} checked={ed[key]} onChange={(e) => void setEd({ [key]: e.target.checked })} />
            </label>
          ))}
          </section>
          <section className="settings-card" id="settings-scm">
          <h3 className="settings-section">
            <Icon name="gitBranch" /> Source control
          </h3>
          <label className="settings-row switch-row">
            <span className="settings-row-text">
              <strong>Fetch in the background</strong>
              <span className="settings-hint">Every 5 minutes while the window is focused, check the remote so the Sync button shows what is new. It never pulls or pushes.</span>
            </span>
            <input type="checkbox" role="switch" className="switch" aria-label="Fetch in the background" checked={settings.autoFetch} onChange={(e) => void update({ autoFetch: e.target.checked })} />
          </label>
          </section>
          <section className="settings-card" id="settings-claude">
          <h3 className="settings-section">
            <Icon name="terminal" /> Claude Code
          </h3>
          <label className="settings-row switch-row">
            <span className="settings-row-text">
              <strong>Connect Claude Code in the terminal to Orbyte</strong>
              <span className="settings-hint">
                Running claude in an Orbyte terminal shows its proposed edits here for review (Accept lets Claude Code write the file; Reject refuses it) and shares the open file and selection. Ctrl+Alt+K in the editor @-mentions the selection. Local only (127.0.0.1, token in ~/.claude/ide). Applies to terminals opened after the change.
              </span>
            </span>
            <input type="checkbox" role="switch" className="switch" aria-label="Connect Claude Code in the terminal to Orbyte" checked={settings.ideBridge} onChange={(e) => void update({ ideBridge: e.target.checked })} />
          </label>
          <label className="settings-row switch-row">
            <span className="settings-row-text">
              <strong>Lean chat turns</strong>
              <span className="settings-hint">
                For chat (propose-mode) turns, Claude Code gets only its read tools plus Orbyte&apos;s tools, and skips your installed skills, plugin commands and your own MCP servers, which cuts the input tokens of every turn. Antigravity skips slash-command and skill expansion. Edit-and-command mode always keeps everything.
              </span>
            </span>
            <input type="checkbox" role="switch" className="switch" aria-label="Lean chat turns" checked={settings.leanChat} onChange={(e) => void update({ leanChat: e.target.checked })} />
          </label>
          <label className="settings-row switch-row">
            <span className="settings-row-text">
              <strong>Auto-compact long chats</strong>
              <span className="settings-hint">
                When a chat&apos;s last run used {settings.compactAt}% or more of the model&apos;s context window, the next message first summarizes the conversation so far (same agent, no tools) and sends that summary instead of the full history. Works for Claude Code and Antigravity. The full history stays visible; &quot;Compact now&quot; is in the composer&apos;s Options.
              </span>
            </span>
            <input type="checkbox" role="switch" className="switch" aria-label="Auto-compact long chats" checked={settings.autoCompact} onChange={(e) => void update({ autoCompact: e.target.checked })} />
          </label>
          <label className="settings-row">
            <span className="settings-row-text">
              <strong>Compact at</strong>
              <span className="settings-hint">Percent of the context window (1–95).</span>
            </span>
            <input
              type="number"
              min={1}
              max={95}
              aria-label="Compact at percent of the context window"
              value={settings.compactAt}
              disabled={!settings.autoCompact}
              onChange={(e) => {
                const n = Math.round(Number(e.target.value));
                if (Number.isFinite(n) && n >= 1 && n <= 95) void update({ compactAt: n });
              }}
            />
          </label>
          </section>
          <section className="settings-card" id="settings-voice">
          <h3 className="settings-section">
            <Icon name="mic" /> Voice commands
          </h3>
          <label className="settings-row switch-row">
            <span className="settings-row-text">
              <strong>Hold to talk to the command bar</strong>
              <span className="settings-hint">
                Hold the shortcut and say a command or a question about Orbyte; let go to run it. Speech is recognised on this computer (the same on-device model as dictation). Answers are shown, never spoken, and anything that changes something asks Yes or No first. Also in View &gt; Voice commands.
              </span>
            </span>
            <input type="checkbox" role="switch" className="switch" aria-label="Voice commands" checked={settings.voiceCommands} onChange={(e) => void update({ voiceCommands: e.target.checked })} />
          </label>
          <div className="settings-row">
            <span className="settings-row-text">
              <strong>Hold-to-talk shortcut</strong>
              <span className="settings-hint">Click, then press the keys you want to hold (at least one of Ctrl, Alt, Shift). Esc keeps the current one.</span>
            </span>
            <VoiceKeyRecorder value={settings.voiceKey} disabled={!settings.voiceCommands} onChange={(k) => void update({ voiceKey: k })} />
          </div>
          </section>
          <section className="settings-card" id="settings-accounts">
          <h3 className="settings-section">
            <Icon name="user" /> Accounts
          </h3>
          <GithubAccount clientId={settings.githubClientId} onClientId={(v) => update({ githubClientId: v })} />
          </section>
          <section className="settings-card" id="settings-storage">
          <h3 className="settings-section">
            <Icon name="trash" /> Storage
          </h3>
          <StorageSettings />
          </section>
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
