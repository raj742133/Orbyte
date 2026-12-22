// Help: the in-app guide. Contents on the left (on top in a narrow pane), searchable; the text comes from help-content.ts
// and the keyboard table from app-shortcuts.ts. Read-only and local: nothing here touches files or the network.
import { useMemo, useRef, useState } from 'react';
import { Icon, type IconName } from './icons';
import { HELP_SECTIONS, searchHelp, shortcutGroups, type HelpBlock } from './help-content';

/** Text with `commands` in backticks shown as code. A lone backtick (Ctrl+`) stays as it is. */
const inline = (text: string) => text.split(/(`[^`]+`)/).map((s, i) => (i % 2 ? <code key={i}>{s.slice(1, -1)}</code> : s));

function Block({ b }: { b: HelpBlock }) {
  switch (b.kind) {
    case 'p':
      return <p className="help-p">{inline(b.text)}</p>;
    case 'steps':
      return (
        <ol className="help-steps">
          {b.items.map((t, i) => (
            <li key={i}>{inline(t)}</li>
          ))}
        </ol>
      );
    case 'list':
      return (
        <ul className="help-list">
          {b.items.map((t, i) => (
            <li key={i}>{inline(t)}</li>
          ))}
        </ul>
      );
    case 'terms':
      return (
        <dl className="help-terms">
          {b.items.map(([t, d]) => (
            <div key={t}>
              <dt>{inline(t)}</dt>
              <dd>{inline(d)}</dd>
            </div>
          ))}
        </dl>
      );
    case 'note':
      return (
        <p className="help-note" data-tone={b.tone}>
          <Icon name={b.tone === 'safety' ? 'shield' : 'info'} />
          <span>{inline(b.text)}</span>
        </p>
      );
    case 'shortcuts':
      return (
        <div className="help-keys">
          {shortcutGroups().map((g) => (
            <table key={g.group} className="help-keys-table">
              <caption>{g.group}</caption>
              <tbody>
                {g.rows.map((r) => (
                  <tr key={r.keys}>
                    <th scope="row">
                      <kbd>{r.keys}</kbd>
                    </th>
                    <td>{r.does}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ))}
        </div>
      );
  }
}

export function HelpPanel() {
  const [q, setQ] = useState('');
  const shown = useMemo(() => searchHelp(q), [q]);
  const body = useRef<HTMLDivElement>(null);
  const jump = (id: string) => body.current?.querySelector(`#help-${id}`)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  return (
    <div className="help-panel">
      <aside className="help-nav" aria-label="Help contents">
        <label className="help-search">
          <Icon name="search" />
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search help…" aria-label="Search help" />
        </label>
        <ul className="help-toc">
          {HELP_SECTIONS.map((s) => {
            const hit = shown.includes(s);
            return (
              <li key={s.id}>
                <button type="button" className="help-toc-btn" disabled={!hit} data-dim={hit ? undefined : ''} onClick={() => jump(s.id)}>
                  <Icon name={s.icon as IconName} />
                  <span>{s.title}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </aside>
      <div className="help-body" ref={body}>
        <header className="help-hero">
          <h3>Orbyte guide</h3>
          <p className="muted">How the app is laid out, how the agents work together, and what always asks you first.</p>
        </header>
        {shown.length === 0 ? <p className="muted help-empty">Nothing matches “{q}”.</p> : null}
        {shown.map((s) => (
          <section key={s.id} id={`help-${s.id}`} className="help-section" aria-labelledby={`help-h-${s.id}`}>
            <h4 id={`help-h-${s.id}`} className="help-h">
              <span className="help-h-icon" aria-hidden="true">
                <Icon name={s.icon as IconName} />
              </span>
              <span>
                {s.title}
                <span className="help-lead muted">{s.lead}</span>
              </span>
            </h4>
            {s.blocks.map((b, i) => (
              <Block key={i} b={b} />
            ))}
          </section>
        ))}
      </div>
    </div>
  );
}
