// Project tabs and the running-agents list. A thin strip under the workbench: one tab per open project with a status
// dot (running agents), a + to open another, and an Agents popover that lists what is running where.
import { useState } from 'react';
import type { ProjectSummary } from '../../shared/schemas/projects';

interface Props {
  list: ProjectSummary[];
  current: string;
  onSelect(id: string): void;
  onAdd(): void;
  onClose(p: ProjectSummary): void;
  /** Display name (folder name or the user's rename). */
  labelOf?(id: string): string;
}


export function ProjectTabs({ list, current, onSelect, onAdd, onClose, labelOf }: Props) {
  const [open, setOpen] = useState(false);
  const label = (p: ProjectSummary, i: number) => labelOf?.(p.id) ?? p.name ?? (i === 0 ? 'Project' : `Project ${i + 1}`);
  const running = list.filter((p) => p.agents > 0);
  return (
    <nav className="project-tabs" aria-label="Open projects">
      <div role="tablist" className="project-tablist">
        {list.map((p, i) => (
          <div key={p.id} className="project-tab" data-active={p.id === current ? '' : undefined}>
            <button type="button" role="tab" aria-selected={p.id === current} className="project-tab-main" onClick={() => onSelect(p.id)}>
              <span className="project-dot" data-open={p.name ? '' : undefined} data-running={p.agents > 0 ? '' : undefined} aria-hidden="true" />
              <span className="project-tab-name">{label(p, i)}</span>
              {p.agents > 0 ? <span className="project-tab-count">{p.agents} running</span> : null}
            </button>
            {p.id !== 'default' || p.name ? (
              <button type="button" className="project-tab-close" aria-label={`Close ${label(p, i)}`} onClick={() => onClose(p)}>
                ×
              </button>
            ) : null}
          </div>
        ))}
        <button type="button" className="project-tab-add" aria-label="Open another project" title="Open another project" onClick={onAdd}>
          +
        </button>
      </div>
      <div className="project-agents">
        <button type="button" className="project-agents-btn" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          Agents{running.length ? ` (${running.reduce((n, p) => n + p.agents, 0)})` : ''}
        </button>
        {open ? (
          <div className="project-agents-pop" role="dialog" aria-label="Running agents">
            {running.length === 0 ? <p className="muted">No agents running.</p> : null}
            {running.map((p) => (
              <button
                key={p.id}
                type="button"
                className="project-agents-row"
                onClick={() => {
                  onSelect(p.id);
                  setOpen(false);
                }}
              >
                <span>{label(p, list.indexOf(p))}</span>
                <span className="muted">{p.agents} running or waiting</span>
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </nav>
  );
}
