// File viewers (Excel, PowerPoint, Word, Images, Jupyter extensions): read-only views of files the text editor cannot
// show well. Bytes come from workspace:readBinary (same path policy as read). Everything is rendered as React text
// nodes and data: images; no HTML, script or macro from a file is ever run.
import { MarkdownPreview } from './MarkdownPreview';
import { useEffect, useState } from 'react';
import { useApi } from './project-api';
import {
  imageMime,
  parseDelimited,
  parseDocx,
  parseNotebook,
  parsePptx,
  parseXlsx,
  type DocBlock,
  type NbCell,
  type Sheet,
  type Slide,
  type ViewerKind,
} from './office-parse';

type Loaded =
  | { kind: 'image'; src: string; size: number }
  | { kind: 'excel'; sheets: Sheet[] }
  | { kind: 'word'; blocks: DocBlock[] }
  | { kind: 'powerpoint'; slides: Slide[] }
  | { kind: 'jupyter'; language: string; cells: NbCell[] };

const toBytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const fmtSize = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

export function FileViewer({ path, kind, text }: { path: string; kind: ViewerKind; text?: string | undefined }) {
  const api = useApi();
  const [state, setState] = useState<{ path: string; data?: Loaded; error?: string } | null>(null);

  useEffect(() => {
    let live = true;
    setState(null);
    void (async () => {
      try {
        let data: Loaded;
        if (kind === 'jupyter' && text !== undefined) data = { kind, ...parseNotebook(text) };
        else if (kind === 'excel' && /\.(csv|tsv)$/i.test(path) && text !== undefined) data = { kind, sheets: [{ name: path.split('/').pop()!, rows: parseDelimited(text, /\.tsv$/i.test(path) ? '\t' : ','), truncated: false }] };
        else {
          const r = await api.workspace.readBinary({ path });
          if (!r.ok) throw new Error(r.message);
          const bytes = () => toBytes(r.data.base64);
          if (kind === 'image') data = { kind, src: `data:${imageMime(path)};base64,${r.data.base64}`, size: r.data.size };
          else if (kind === 'excel') data = { kind, sheets: parseXlsx(bytes()) };
          else if (kind === 'word') data = { kind, blocks: parseDocx(bytes()) };
          else if (kind === 'powerpoint') data = { kind, slides: parsePptx(bytes()) };
          else data = { kind: 'jupyter', ...parseNotebook(new TextDecoder().decode(bytes())) };
        }
        if (live) setState({ path, data });
      } catch (e) {
        if (live) setState({ path, error: e instanceof Error ? e.message : 'The file could not be shown.' });
      }
    })();
    return () => {
      live = false;
    };
  }, [api, path, kind, text]);

  if (!state) return <p className="muted viewer-msg">Opening…</p>;
  if (state.error || !state.data) return <p role="alert" className="error viewer-msg">This file could not be shown: {state.error}</p>;
  const d = state.data;
  return (
    <div className={`file-viewer viewer-${d.kind}`} data-testid="file-viewer" data-kind={d.kind}>
      {d.kind === 'image' ? <ImageView src={d.src} size={d.size} name={path.split('/').pop()!} /> : null}
      {d.kind === 'excel' ? <SheetView sheets={d.sheets} /> : null}
      {d.kind === 'word' ? <DocView blocks={d.blocks} /> : null}
      {d.kind === 'powerpoint' ? <SlidesView slides={d.slides} /> : null}
      {d.kind === 'jupyter' ? <NotebookView cells={d.cells} language={d.language} /> : null}
    </div>
  );
}

function ImageView({ src, size, name }: { src: string; size: number; name: string }) {
  const [zoom, setZoom] = useState<'fit' | 'actual'>('fit');
  const [dims, setDims] = useState<string>('');
  return (
    <>
      <div className="viewer-bar">
        <span className="muted">
          {dims} {dims ? '·' : ''} {fmtSize(size)}
        </span>
        <button type="button" className="btn small ghost" aria-pressed={zoom === 'actual'} onClick={() => setZoom((z) => (z === 'fit' ? 'actual' : 'fit'))}>
          {zoom === 'fit' ? 'Actual size' : 'Fit to window'}
        </button>
      </div>
      <div className="image-stage">
        <img src={src} alt={name} className={zoom === 'fit' ? 'img-fit' : 'img-actual'} onLoad={(e) => setDims(`${e.currentTarget.naturalWidth} × ${e.currentTarget.naturalHeight}`)} />
      </div>
    </>
  );
}

const colName = (i: number) => {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
};

function SheetView({ sheets }: { sheets: Sheet[] }) {
  const [i, setI] = useState(0);
  const sheet = sheets[Math.min(i, sheets.length - 1)];
  if (!sheet) return <p className="muted viewer-msg">This workbook has no sheets.</p>;
  const cols = Math.max(1, ...sheet.rows.map((r) => r.length));
  return (
    <>
      <div className="sheet-scroll">
        <table className="sheet-table">
          <thead>
            <tr>
              <th />
              {Array.from({ length: cols }, (_, c) => (
                <th key={c} scope="col">{colName(c)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sheet.rows.map((row, r) => (
              <tr key={r}>
                <th scope="row">{r + 1}</th>
                {Array.from({ length: cols }, (_, c) => (
                  <td key={c} className={/^-?\d+(\.\d+)?$/.test(row[c] ?? '') ? 'num' : undefined}>{row[c] ?? ''}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="sheet-tabs" role="tablist" aria-label="Sheets">
        {sheets.map((s, n) => (
          <button key={n} type="button" role="tab" aria-selected={n === i} className={n === i ? 'active' : ''} onClick={() => setI(n)}>
            {s.name}
          </button>
        ))}
        {sheet.truncated ? <span className="muted">Showing the first 2,000 rows and 100 columns.</span> : null}
      </div>
    </>
  );
}

function DocView({ blocks }: { blocks: DocBlock[] }) {
  if (!blocks.length) return <p className="muted viewer-msg">This document is empty.</p>;
  return (
    <article className="doc-page">
      {blocks.map((b, i) => {
        if (b.type === 'table')
          return (
            <table key={i} className="doc-table">
              <tbody>
                {b.rows.map((r, j) => (
                  <tr key={j}>{r.map((c, k) => <td key={k}>{c}</td>)}</tr>
                ))}
              </tbody>
            </table>
          );
        const runs = b.runs.map((r, j) => {
          let n: React.ReactNode = r.text;
          if (r.bold) n = <strong>{n}</strong>;
          if (r.italic) n = <em>{n}</em>;
          if (r.underline) n = <u>{n}</u>;
          return <span key={j}>{n}</span>;
        });
        if (b.level >= 1 && b.level <= 3) {
          const H = (['h1', 'h2', 'h3'] as const)[b.level - 1]!;
          return <H key={i}>{runs}</H>;
        }
        return (
          <p key={i} className={b.list ? 'doc-li' : undefined}>
            {runs.length ? runs : ' '}
          </p>
        );
      })}
    </article>
  );
}

function SlidesView({ slides }: { slides: Slide[] }) {
  if (!slides.length) return <p className="muted viewer-msg">This presentation has no slides.</p>;
  return (
    <div className="slides">
      {slides.map((s) => (
        <section key={s.n} className="slide" aria-label={`Slide ${s.n}`}>
          <span className="slide-no">{s.n}</span>
          {s.paragraphs.map((p, i) => (i === 0 ? <h3 key={i}>{p}</h3> : <p key={i}>{p}</p>))}
          {s.images.length ? (
            <div className="slide-images">
              {s.images.map((im, i) => (
                <img key={i} alt="" src={`data:${im.mime};base64,${im.base64}`} />
              ))}
            </div>
          ) : null}
        </section>
      ))}
    </div>
  );
}

const stripTags = (html: string) => new DOMParser().parseFromString(html, 'text/html').body.textContent ?? '';

function NotebookView({ cells, language }: { cells: NbCell[]; language: string }) {
  return (
    <div className="notebook">
      <p className="muted viewer-note">Read-only view ({language}). Cells are not run; outputs are the ones saved in the file.</p>
      {cells.map((c, i) => (
        <section key={i} className={`nb-cell nb-${c.type}`}>
          {c.type === 'code' ? <span className="nb-count">[{c.count ?? ' '}]</span> : null}
          <div className="nb-body">
            {c.type === 'markdown' ? <div className="nb-md"><MarkdownPreview source={c.source} path="" /></div> : <pre className="nb-src">{c.source}</pre>}
            {c.outputs.map((o, j) =>
              o.kind === 'image' ? (
                <img key={j} className="nb-img" alt="Cell output" src={`data:${o.mime};base64,${o.base64}`} />
              ) : (
                <pre key={j} className={o.kind === 'error' ? 'nb-out nb-err' : 'nb-out'}>
                  {o.kind === 'html' ? stripTags(o.html) : o.text}
                </pre>
              ),
            )}
          </div>
        </section>
      ))}
    </div>
  );
}
