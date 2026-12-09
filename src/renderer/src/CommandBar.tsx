// Command bar (Alt+Space): type what you want in plain words, see exactly what will happen, press Enter to do it.
// Parsing is local (intent.ts). Nothing runs on typing; "send" fills a prompt but never sends it.
import { useEffect, useMemo, useRef, useState } from 'react';
import { DESIGNS, DESIGN_LABELS, designFromName, setDesign, type Design } from './design';
import { GO_PANE_EVENT } from './app-shortcuts';
import { describeIntent, PANEL_AREA, parseIntent, type Intent } from './intent';
import { getModePrefs, setModePrefs } from './layout-mode';
import { insertIntoPrompt, openChat, useProjects } from './projects-context';

const EXAMPLES = ['open <project>', 'new chat in <project>', 'send fix the tests to <project>', 'go to missions', 'go to board', 'switch to agent', 'design orbyte', 'help'];

export function CommandBar() {
  const projects = useProjects();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && e.code === 'Space') {
        e.preventDefault();
        setOpen((v) => !v);
      } else if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => {
    if (open) (setQ(''), requestAnimationFrame(() => input.current?.focus()));
  }, [open]);

  const list = useMemo(() => (projects?.list ?? []).filter((p) => p.name !== null).map((p) => ({ id: p.id, label: projects!.labelOf(p.id) })), [projects]);
  const current = list.find((p) => p.id === projects?.current) ?? null;
  const intent = useMemo(() => parseIntent(q, list, current, [...DESIGNS, ...DESIGNS.map((d) => DESIGN_LABELS[d].toLowerCase())]), [q, list, current]);

  const run = (i: Intent) => {
    setOpen(false);
    if (i.kind === 'project') projects?.select(i.projectId);
    else if (i.kind === 'new-chat' || i.kind === 'type') {
      projects?.select(i.projectId);
      openChat(i.projectId, null);
      if (i.kind === 'type') setTimeout(() => insertIntoPrompt(i.projectId, i.text), 50);
    } else if (i.kind === 'layout') setModePrefs({ ...getModePrefs(), layout: i.layout });
    else if (i.kind === 'design') setDesign(designFromName(i.design) as Design);
    else if (i.kind === 'panel') {
      // The shell on screen decides: in the Agent layout the pane opens beside the Assistant (Source control as the Git
      // tab of Changes & Git, the Terminal in the Code pane); the layout never changes.
      const area = PANEL_AREA[i.panel as keyof typeof PANEL_AREA];
      if (area) window.dispatchEvent(new CustomEvent(GO_PANE_EVENT, { detail: { projectId: projects?.current, area } }));
    }
  };

  if (!open) return null;
  return (
    <div className="cmdbar-scrim" onMouseDown={() => setOpen(false)}>
      <div className="cmdbar" role="dialog" aria-label="Command bar" onMouseDown={(e) => e.stopPropagation()}>
        <input
          ref={input}
          className="cmdbar-input"
          aria-label="What do you want to do?"
          placeholder="What do you want to do?"
          value={q}
          maxLength={400}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && intent) (e.preventDefault(), run(intent));
          }}
        />
        <div className="cmdbar-plan" role="status" aria-live="polite">
          {intent ? (
            <>
              <span className="cmdbar-verb">{intent.kind === 'design' ? `Use the ${DESIGN_LABELS[designFromName(intent.design) ?? 'bento']} design` : describeIntent(intent)}</span>
              <kbd>Enter</kbd>
            </>
          ) : q.trim() ? (
            <span className="muted">Not understood. Try one of the examples below.</span>
          ) : (
            <span className="muted">Nothing happens until you press Enter.</span>
          )}
        </div>
        <ul className="cmdbar-examples">
          {EXAMPLES.map((x) => (
            <li key={x}>
              <button type="button" onClick={() => (setQ(x.replace(/<project>/, current?.label ?? 'project')), input.current?.focus())}>
                {x}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
