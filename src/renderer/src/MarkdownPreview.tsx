// Rendered view of a Markdown file, beside or instead of the editor. Built from md-parse's tree as React elements:
// no HTML from the file is ever injected. Links: #anchors scroll within the preview, relative links to other files
// open them in the editor, web links are shown with their address and opened only through the app's browser panel.
import { Fragment, useMemo, useRef, type ReactNode } from 'react';
import { inlineText, parseMarkdown, slugify, type Block, type Inline } from './md-parse';

interface Props {
  source: string;
  /** Workspace-relative path of the file being previewed (for relative links). */
  path: string;
  onOpenFile?: (path: string, line?: number) => void;
  onOpenUrl?: (url: string) => void;
  /** An agent's reply in the chat instead of a file: no heading ids or front matter, single line breaks stay visible. */
  chat?: boolean;
  renderCode?: (lang: string, code: string) => ReactNode;
  /** Finds the project file that inline code or a link names; those then open it. */
  matchFile?: (ref: string) => { path: string; line?: number } | null;
}

const resolveRel = (from: string, href: string): string | null => {
  const clean = href.split('#')[0]!.split('?')[0]!;
  if (!clean) return null;
  const parts = (clean.startsWith('/') ? [] : from.split('/').slice(0, -1)).concat(clean.replace(/^\//, '').split('/'));
  const out: string[] = [];
  for (const p of parts) {
    if (p === '' || p === '.') continue;
    if (p === '..') {
      if (!out.length) return null; // outside the project
      out.pop();
    } else out.push(decodeURIComponent(p));
  }
  return out.join('/') || null;
};

export function MarkdownPreview({ source, path, onOpenFile, onOpenUrl, chat = false, renderCode, matchFile }: Props) {
  const blocks = useMemo(() => parseMarkdown(source, { frontMatter: !chat }), [source, chat]);
  const root = useRef<HTMLDivElement>(null);

  const follow = (href: string) => {
    if (href.startsWith('#')) {
      const el = root.current?.querySelector(`[id="${CSS.escape(href.slice(1))}"]`);
      el?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    } else if (/^https?:\/\//i.test(href)) onOpenUrl?.(href);
    else if (!/^[a-z][\w+.-]*:/i.test(href)) {
      const p = resolveRel(path, href);
      if (p) onOpenFile?.(p);
    }
  };

  const inl = (c: Inline[], key = ''): ReactNode[] =>
    c.map((n, i) => {
      const k = `${key}${i}`;
      switch (n.t) {
        case 'text':
          return <Fragment key={k}>{n.v}</Fragment>;
        case 'code':
          {
            const file = matchFile?.(n.v);
            if (!file) return <code key={k}>{n.v}</code>;
            return (
              <button key={k} type="button" className="md-file" title={`Open ${file.path}${file.line ? `, line ${file.line}` : ''}`} onClick={() => onOpenFile?.(file.path, file.line)}>
                <code>{n.v}</code>
              </button>
            );
          }
        case 'strong':
          return <strong key={k}>{inl(n.c, k)}</strong>;
        case 'em':
          return <em key={k}>{inl(n.c, k)}</em>;
        case 'del':
          return <del key={k}>{inl(n.c, k)}</del>;
        case 'img':
          return (
            <span key={k} className="md-img" title={n.src}>
              [image: {n.alt || n.src}]
            </span>
          );
        case 'link': {
          const file = matchFile?.(n.href);
          if (file)
            return (
              <button key={k} type="button" className="md-file" title={`Open ${file.path}${file.line ? `, line ${file.line}` : ''}`} onClick={() => onOpenFile?.(file.path, file.line)}>
                {inl(n.c, k)}
              </button>
            );
          // In chat only web links lead anywhere: a file link the project doesn't have stays text.
          if (chat && !/^https?:\/\//i.test(n.href)) return <span key={k} title={n.href}>{inl(n.c, k)}</span>;
          const safe = /^(https?:\/\/|#|\.{0,2}\/|[\w-])/i.test(n.href) && !/^(javascript|data|vbscript|file):/i.test(n.href);
          return safe ? (
            <a
              key={k}
              href={n.href}
              title={n.href}
              onClick={(e) => {
                e.preventDefault();
                follow(n.href);
              }}
            >
              {inl(n.c, k)}
            </a>
          ) : (
            <span key={k}>{inl(n.c, k)}</span>
          );
        }
      }
    });

  const seen = new Map<string, number>();
  const block = (b: Block, k: string): ReactNode => {
    switch (b.t) {
      case 'h': {
        const base = slugify(inlineText(b.c));
        const n = seen.get(base) ?? 0;
        seen.set(base, n + 1);
        const id = n ? `${base}-${n}` : base;
        const H = `h${b.level}` as 'h1';
        return (
          <H key={k} id={chat ? undefined : id}>
            {inl(b.c)}
          </H>
        );
      }
      case 'p':
        return <p key={k}>{inl(b.c)}</p>;
      case 'code':
        if (renderCode) return <Fragment key={k}>{renderCode(b.lang, b.v)}</Fragment>;
        return (
          <pre key={k} data-lang={b.lang || undefined}>
            <code>{b.v}</code>
          </pre>
        );
      case 'quote':
        return <blockquote key={k}>{b.c.map((x, i) => block(x, `${k}.${i}`))}</blockquote>;
      case 'hr':
        return <hr key={k} />;
      case 'list': {
        const items = b.items.map((it, i) => {
          // A tight item (one paragraph) renders without a <p>, like GitHub.
          const only = it.c.length === 1 && it.c[0]!.t === 'p' ? inl((it.c[0] as { c: Inline[] }).c) : it.c.map((x, j) => block(x, `${k}.${i}.${j}`));
          return (
            <li key={i} className={it.task === null ? undefined : 'md-task'}>
              {it.task !== null && <input type="checkbox" checked={it.task} readOnly disabled aria-label={it.task ? 'Done' : 'Not done'} />}
              {only}
            </li>
          );
        });
        return b.ordered ? (
          <ol key={k} start={b.start}>
            {items}
          </ol>
        ) : (
          <ul key={k}>{items}</ul>
        );
      }
      case 'table':
        return (
          <div key={k} className="md-table">
            <table>
              <thead>
                <tr>
                  {b.head.map((c, i) => (
                    <th key={i} style={b.align[i] ? { textAlign: b.align[i]! } : undefined}>
                      {inl(c)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {b.rows.map((r, ri) => (
                  <tr key={ri}>
                    {b.head.map((_, i) => (
                      <td key={i} style={b.align[i] ? { textAlign: b.align[i]! } : undefined}>
                        {r[i] ? inl(r[i]!) : null}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
    }
  };

  if (chat) return <div className="md-chat msg-text">{blocks.map((b, i) => block(b, String(i)))}</div>;
  return (
    <div ref={root} className="md-preview" data-testid="md-preview" aria-label="Markdown preview">
      {blocks.length ? blocks.map((b, i) => block(b, String(i))) : <p className="muted">Nothing to preview yet.</p>}
    </div>
  );
}
