// First-run setup, four short steps: look (design and light/dark), a project folder, the agents (Claude Code and the
// Antigravity CLI: installed, signed in, or how to install them), and a quick tour of the IDE and Agent layouts.
// Skippable at every step; reopened from Help (menu, Help pane) and, at the Agents step, by any "set up agents" link.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { AgentSetup } from './AgentSetup';
import { DESIGNS, DESIGN_LABELS, getDesign, setDesign, subscribeDesign } from './design';
import { Icon } from './icons';
import { getModePrefs, setModePrefs, subscribeModePrefs } from './layout-mode';
import { useProjects } from './projects-context';
import { OPEN_SETUP_EVENT } from './sign-in';
import type { AppStore } from './store';
import { refreshTools } from './tool-status';

export const ONBOARDED_KEY = 'orbyte:onboarded';
/** Opens the first-run dialog at its first step (Help → Welcome tour). */
export const OPEN_ONBOARDING_EVENT = 'orbyte:open-onboarding';
export const STEPS = ['Look', 'Project', 'Agents', 'Layouts'] as const;
export type Step = 0 | 1 | 2 | 3;

const DESIGN_HINT: Record<(typeof DESIGNS)[number], string> = {
  bento: 'Rounded tiles on warm paper, a bottom dock',
  warp: 'Flat and dense, monospaced',
  drift: 'Slate panes split by hairlines',
  glass: 'Translucent panels over a gradient',
};

export const isOnboarded = (s: Pick<Storage, 'getItem'> = localStorage): boolean => {
  try {
    return s.getItem(ONBOARDED_KEY) === '1';
  } catch {
    return true;
  }
};
const markOnboarded = () => {
  try {
    localStorage.setItem(ONBOARDED_KEY, '1');
  } catch {
    /* a convenience */
  }
};

export function Onboarding({ useStore }: { useStore: AppStore }) {
  const info = useStore((s) => s.info);
  const loaded = useStore((s) => s.loaded);
  const theme = useStore((s) => s.settings.theme);
  const update = useStore((s) => s.update);
  const design = useSyncExternalStore(subscribeDesign, getDesign);
  const projects = useProjects();
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<Step>(0);
  const dialog = useRef<HTMLDivElement>(null);
  const layout = useSyncExternalStore(subscribeModePrefs, getModePrefs).layout;

  // First run: once settings and app info are in, unless this is an isolated test run.
  useEffect(() => {
    if (!loaded || !info || info.testRun || isOnboarded()) return;
    setStep(0);
    setOpen(true);
  }, [loaded, info]);
  useEffect(() => {
    const atStart = () => (setStep(0), setOpen(true));
    const atAgents = () => (setStep(2), setOpen(true), void refreshTools());
    window.addEventListener(OPEN_ONBOARDING_EVENT, atStart);
    window.addEventListener(OPEN_SETUP_EVENT, atAgents);
    return () => {
      window.removeEventListener(OPEN_ONBOARDING_EVENT, atStart);
      window.removeEventListener(OPEN_SETUP_EVENT, atAgents);
    };
  }, []);
  useEffect(() => {
    if (open) requestAnimationFrame(() => dialog.current?.focus());
  }, [open, step]);
  if (!open) return null;
  const close = () => {
    markOnboarded();
    setOpen(false);
  };
  const folder = projects?.list.find((p) => p.id === projects.current)?.name ?? null;
  const pickLayout = (l: 'ide' | 'chat') => {
    setModePrefs({ ...getModePrefs(), layout: l });
  };

  return (
    <div className="confirm-backdrop onboarding-backdrop">
      <div
        ref={dialog}
        className="onboarding"
        role="dialog"
        aria-modal="true"
        aria-labelledby="onb-title"
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key === 'Escape') close();
        }}
      >
        <header className="onb-head">
          <span className="onb-logo" aria-hidden="true">
            <Icon name="logo" />
          </span>
          <div className="onb-title-wrap">
            <h2 id="onb-title">{['Make it yours', 'Open a project', 'Connect your agents', 'Two layouts'][step]}</h2>
            <p className="small muted">Step {step + 1} of {STEPS.length} · you can change all of this later</p>
          </div>
          <button type="button" className="btn small ghost onb-skip" onClick={close}>
            Skip
          </button>
        </header>
        <ol className="onb-steps" aria-label="Steps">
          {STEPS.map((s, i) => (
            <li key={s} aria-current={i === step ? 'step' : undefined} data-done={i < step || undefined}>
              <button type="button" onClick={() => setStep(i as Step)}>
                <span className="onb-step-n">{i + 1}</span>
                {s}
              </button>
            </li>
          ))}
        </ol>
        <div className="onb-body">
          {step === 0 ? (
            <>
              <fieldset className="onb-field">
                <legend>Design</legend>
                <div className="onb-designs">
                  {DESIGNS.map((d) => (
                    <label key={d} className="onb-design" data-design-swatch={d}>
                      <input type="radio" name="onb-design" checked={design === d} onChange={() => setDesign(d)} />
                      <span className="onb-design-name">{DESIGN_LABELS[d]}</span>
                      <span className="small muted">{DESIGN_HINT[d]}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
              <fieldset className="onb-field">
                <legend>Theme</legend>
                <div className="options segmented">
                  {(['light', 'dark', 'system'] as const).map((t) => (
                    <label key={t} className="option">
                      <input type="radio" name="onb-theme" checked={theme === t} onChange={() => void update({ theme: t })} />
                      <span>{t === 'system' ? 'Match system' : t === 'light' ? 'Light' : 'Dark'}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
            </>
          ) : step === 1 ? (
            <div className="onb-folder">
              <p>Each folder you open becomes a project with its own chats, terminal, browser, notes and boards.</p>
              {folder ? (
                <p className="onb-ok">
                  <Icon name="circleCheck" /> <strong>{folder}</strong> is open.
                </p>
              ) : null}
              <button type="button" className="btn primary" onClick={() => void projects?.add()}>
                <Icon name="folderOpen" /> {folder ? 'Open another folder…' : 'Choose a project folder…'}
              </button>
              <p className="small muted">No folder yet? Skip this step; the Assistant and the sidebar both offer Open folder.</p>
            </div>
          ) : step === 2 ? (
            <div className="onb-agents">
              <p className="small">Orbyte runs the agent CLIs installed on this computer with their own sign-in. Orbyte never reads that sign-in and never installs anything.</p>
              <AgentSetup onSignIn={close} />
            </div>
          ) : (
            <div className="onb-layouts">
              {(
                [
                  ['ide', 'IDE', 'code', 'Explorer, editor and terminal in the middle, the Assistant docked beside them. The rail switches views; rarely used ones sit under More.'],
                  ['chat', 'Agent', 'message', 'The conversation in the middle with your chats on the left and one side pane on the right: Code, Board, Browser, Notes, Changes & Git, Skills, Missions or Help.'],
                ] as const
              ).map(([id, name, icon, text]) => (
                <button key={id} type="button" className="onb-layout" aria-pressed={layout === id} onClick={() => pickLayout(id)}>
                  <span className="onb-layout-head">
                    <Icon name={icon} /> <strong>{name}</strong>
                    {layout === id ? <span className="small muted">current</span> : null}
                  </span>
                  <span className="small muted">{text}</span>
                </button>
              ))}
              <ul className="onb-keys small">
                <li><kbd>Ctrl+Alt+L</kbd> switch layout</li>
                <li><kbd>Alt+Space</kbd> command bar: type what you want</li>
                <li><kbd>F1</kbd> help · reopen this tour from Help</li>
              </ul>
            </div>
          )}
        </div>
        <footer className="onb-foot">
          <button type="button" className="btn small ghost" disabled={step === 0} onClick={() => setStep((s) => (s - 1) as Step)}>
            Back
          </button>
          {step < 3 ? (
            <button type="button" className="btn small primary" onClick={() => setStep((s) => (s + 1) as Step)}>
              Next
            </button>
          ) : (
            <button type="button" className="btn small primary" onClick={close}>
              Start using Orbyte
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}
