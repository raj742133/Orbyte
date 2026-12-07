import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { parseHunks } from './hunks';
import { Button } from '@astryxdesign/core/Button';
import * as monaco from './monaco';
import { Icon } from './icons';
import { confirmDialog } from './ConfirmDialog';
import { toast } from './Toast';
import type { WorkspaceStore } from './workspace-store';
import { isExcalidrawPath, parseScene } from './excalidraw-scene';
import { insertIntoPrompt } from './projects-context';
import { lineRef } from './intent';
import { useProjectId } from './project-api';

// The drawing board is a large bundle: it is only fetched the first time a .excalidraw file is opened.
const ExcalidrawEditor = lazy(() => import('./ExcalidrawEditor'));

const LANG_BY_EXT: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  json: 'json', md: 'markdown', css: 'css', scss: 'scss', html: 'html', htm: 'html',
  py: 'python', rs: 'rust', go: 'go', java: 'java', c: 'c', h: 'c', cpp: 'cpp', cs: 'csharp',
  sh: 'shell', ps1: 'powershell', yml: 'yaml', yaml: 'yaml', xml: 'xml', sql: 'sql', toml: 'ini', ini: 'ini',
};
/** How long a live-edit highlight stays on screen. */
const LIVE_MS = 12_000;
const langFor = (path: string) => LANG_BY_EXT[path.split('.').pop()?.toLowerCase() ?? ''] ?? 'plaintext';

// Monaco keeps its syntax colours; the background is the opaque --surface-0 token (resolved, since Monaco needs hex).
function defineThemes() {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim();
  const bg = v('--surface-0');
  const dark = document.documentElement.getAttribute('data-theme') !== 'light';
  const colors: Record<string, string> = bg
    ? {
        'editor.background': bg,
        'editorGutter.background': bg,
        'minimap.background': bg,
        'editorWidget.background': v('--surface-2') || bg,
        'editorLineNumber.foreground': v('--text-faint') || '#566178',
        'editorLineNumber.activeForeground': v('--text-secondary') || '#aab4c8',
        'editor.lineHighlightBackground': dark ? '#ffffff08' : '#0f172a08',
        'editor.lineHighlightBorder': '#00000000',
        'editorIndentGuide.background1': dark ? '#ffffff0f' : '#0f172a14',
        'editor.selectionBackground': dark ? '#3b7bff40' : '#3b7bff30',
        'scrollbarSlider.background': dark ? '#ffffff14' : '#0f172a1a',
      }
    : {};
  // Syntax colours tuned to the navy palette (vs-dark / vs supply the rest).
  const rules = dark
    ? [
        { token: 'comment', foreground: '5b6a85', fontStyle: 'italic' },
        { token: 'keyword', foreground: 'c4a1ff' },
        { token: 'string', foreground: '8fe0b0' },
        { token: 'number', foreground: 'ffc27a' },
        { token: 'type', foreground: '7fd1ff' },
      ]
    : [
        { token: 'comment', foreground: '7a879c', fontStyle: 'italic' },
        { token: 'keyword', foreground: '6d3fd1' },
        { token: 'string', foreground: '17743c' },
        { token: 'number', foreground: 'b45309' },
        { token: 'type', foreground: '0b6aa8' },
      ];
  monaco.editor.defineTheme('orbyte-dark', { base: 'vs-dark', inherit: true, rules, colors });
  monaco.editor.defineTheme('orbyte-light', { base: 'vs', inherit: true, rules, colors });
}
defineThemes();

// Same mechanism the menu bar uses: the existing global shortcut handlers do the work.
const pressKey = (key: string, shift: boolean) =>
  window.dispatchEvent(new KeyboardEvent('keydown', { key: shift ? key.toUpperCase() : key, ctrlKey: true, shiftKey: shift, bubbles: true }));

const modelUri = (p: string) => `/${p}`;

function themeName() {
  return document.documentElement.dataset.theme === 'light' ? 'orbyte-light' : 'orbyte-dark';
}

export function EditorPane({ useWs }: { useWs: WorkspaceStore }) {
  const host = useRef<HTMLDivElement>(null);
  const closeRef = useRef<(p: string) => void | Promise<void>>(() => {});
  const projectIdRef = useRef(useProjectId());
  const editor = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const path = useWs((s) => s.file?.path);
  const tabs = useWs((s) => s.tabs);
  const fileHash = useWs((s) => s.file?.hash);
  const draft = useWs((s) => s.file?.draft);
  const [asText, setAsText] = useState(false);
  useEffect(() => setAsText(false), [path]);
  // A .excalidraw file opens on the drawing board; one that is not a valid scene (or the user's choice) falls back to the text editor.
  const isBoardFile = isExcalidrawPath(path);
  const sceneOk = useMemo(() => (isBoardFile && draft !== undefined ? parseScene(draft).ok : false), [isBoardFile, draft === undefined, path, asText]); // eslint-disable-line react-hooks/exhaustive-deps
  const board = isBoardFile && sceneOk && !asText;
  const dirty = useWs((s) => !!s.file && s.file.draft !== s.file.content);
  const busy = useWs((s) => s.busy);
  const error = useWs((s) => s.error);
  const diff = useWs((s) => s.diff);
  const reveal = useWs((s) => s.reveal);
  const live = useWs((s) => s.live);
  const { save, edit, showDiff, closeDiff, activate, closeTab, setCursor } = useWs.getState();
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; path: string } | null>(null);
  useEffect(() => {
    if (!tabMenu) return;
    const off = () => setTabMenu(null);
    window.addEventListener('click', off);
    window.addEventListener('blur', off);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && off();
    window.addEventListener('keydown', esc);
    return () => {
      window.removeEventListener('keydown', esc);
      window.removeEventListener('click', off);
      window.removeEventListener('blur', off);
    };
  }, [tabMenu]);
  const copyText = (t: string) => void navigator.clipboard?.writeText(t).then(() => toast('Copied.')).catch(() => undefined);
  const absPath = (rel: string) => {
    const root = useWs.getState().info?.root ?? '';
    const sep = root.includes(String.fromCharCode(92)) ? String.fromCharCode(92) : '/';
    return `${root}${sep}${rel.split('/').join(sep)}`;
  };
  /** Closes the given tabs; ones with unsaved edits are kept (nothing is discarded from a bulk close). */
  const closeMany = (paths: string[]) => paths.forEach((p) => closeTab(p));
  const close = async (p: string) => {
    const t = useWs.getState().tabs.find((x) => x.path === p);
    if (t && t.draft !== t.content && !(await confirmDialog(`${p.split('/').pop()} has unsaved changes. Close it and discard them?`, 'Discard and close'))) return;
    closeTab(p, true);
  };

  // One editor instance for the pane's lifetime.
  useEffect(() => {
    const ed = monaco.editor.create(host.current!, {
      automaticLayout: true,
      minimap: { enabled: false },
      overviewRulerBorder: false,
      overviewRulerLanes: 0,
      hideCursorInOverviewRuler: true,
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim() || undefined,
      theme: themeName(),
      readOnly: true,
      // No network-backed or code-executing features: links are not opened from the editor.
      links: false,
    });
    ed.onDidChangeModelContent(() => edit(ed.getValue()));
    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => void useWs.getState().save());
    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyW, () => {
      const p = useWs.getState().file?.path;
      if (p) closeRef.current(p);
    });
    // Ctrl+L: type @path#Lstart-end for the selection (or the cursor line) into this project's chat prompt.
    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyL, () => {
      const p = useWs.getState().file?.path;
      const sel = ed.getSelection();
      if (!p || !sel) return;
      const end = sel.endColumn === 1 && sel.endLineNumber > sel.startLineNumber ? sel.endLineNumber - 1 : sel.endLineNumber;
      insertIntoPrompt(projectIdRef.current, lineRef(p, sel.startLineNumber, end));
    });
    ed.onDidChangeCursorPosition((e) => setCursor(e.position.lineNumber, e.position.column));
    editor.current = ed;
    const themeObserver = new MutationObserver(() => { defineThemes(); monaco.editor.setTheme(themeName()); });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => {
      themeObserver.disconnect();
      ed.getModel()?.dispose();
      ed.dispose();
      editor.current = null;
    };
  }, [edit, useWs]);

  closeRef.current = close;

  // Swap the model when a different file is opened.
  useEffect(() => {
    const ed = editor.current;
    const f = useWs.getState().file;
    if (!ed) return;
    const old = ed.getModel();
    if (f && old && path === f.path && old.uri.path === modelUri(f.path)) {
      // Same file: only replace the text when it was changed from outside (agent patch, reload), never on a save.
      if (old.getValue() !== f.draft) old.setValue(f.draft);
      return;
    }
    if (f) {
      const model = monaco.editor.createModel(f.draft, langFor(f.path), monaco.Uri.from({ scheme: 'orbyte', path: modelUri(f.path) }));
      model.setEOL(f.eol === 'crlf' ? monaco.editor.EndOfLineSequence.CRLF : monaco.editor.EndOfLineSequence.LF);
      ed.setModel(model);
      ed.updateOptions({ readOnly: false });
    } else {
      ed.setModel(null);
      ed.updateOptions({ readOnly: true });
    }
    old?.dispose();
  }, [path, fileHash, useWs]);

  // Search results: move the caret to the requested line once the right model is showing.
  useEffect(() => {
    const ed = editor.current;
    if (!ed || !reveal || reveal.path !== path) return;
    const line = Math.min(reveal.line, ed.getModel()?.getLineCount() ?? 1);
    ed.setPosition({ lineNumber: line, column: 1 });
    ed.revealLineInCenter(line);
    ed.focus();
  }, [reveal, path]);

  // Live edit: mark the lines the assistant just changed in this file, scroll to the first one, and fade the marks after a while.
  const [liveNote, setLiveNote] = useState<{ added: number; removed: number } | null>(null);
  useEffect(() => {
    const ed = editor.current;
    const model = ed?.getModel();
    if (!ed || !model || !live || live.path !== path || Date.now() - live.n > LIVE_MS) return setLiveNote(null);
    const max = model.getLineCount();
    const marks: monaco.editor.IModelDeltaDecoration[] = [
      ...live.changes.added.filter((l) => l <= max).map((l) => ({ range: new monaco.Range(l, 1, l, 1), options: { isWholeLine: true, className: 'live-added-line', linesDecorationsClassName: 'live-added-gutter' } })),
      ...live.changes.removed.filter((l) => l <= max).map((l) => ({ range: new monaco.Range(l, 1, l, 1), options: { linesDecorationsClassName: 'live-removed-gutter' } })),
    ];
    const col = ed.createDecorationsCollection(marks);
    setLiveNote({ added: live.changes.added.length, removed: live.changes.removed.length });
    const first = live.changes.added[0] ?? live.changes.removed[0];
    if (first && first <= max) ed.revealLineInCenterIfOutsideViewport(first);
    const t = setTimeout(() => { col.clear(); setLiveNote(null); }, Math.max(500, LIVE_MS - (Date.now() - live.n)));
    return () => { clearTimeout(t); col.clear(); };
  }, [live, path, fileHash]);

  return (
    <div className="editor-pane">
      <div className="editor-toolbar">
        {tabs.length ? (
          <div className="editor-tabs" role="tablist" aria-label="Open files">
            {tabs.map((t) => {
              const name = t.path.slice(t.path.lastIndexOf('/') + 1);
              const isDirty = t.draft !== t.content;
              const active = t.path === path;
              return (
                <span
                  key={t.path}
                  role="tab"
                  aria-selected={active}
                  className={`editor-tab${active ? ' active' : ''}`}
                  title={t.path}
                  onClick={() => activate(t.path)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setTabMenu({ x: e.clientX, y: e.clientY, path: t.path });
                  }}
                  onAuxClick={(e) => e.button === 1 && close(t.path)}
                >
                  <Icon name="fileCode" />
                  <span className="editor-file">{name}</span>
                  {isDirty && (
                    <span className="dirty" aria-label="Unsaved changes">
                      <Icon name="dot" />
                    </span>
                  )}
                  <button
                    type="button"
                    className="tab-close"
                    aria-label={`Close ${name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      close(t.path);
                    }}
                  >
                    <Icon name="x" />
                  </button>
                </span>
              );
            })}
          </div>
        ) : null}
        {path && (
          <span className="toolbar-actions">
            {isBoardFile && sceneOk ? <Button variant="ghost" label={asText ? 'Show board' : 'Show source'} aria-pressed={asText} onClick={() => setAsText((v) => !v)} /> : null}
            <Button variant="ghost" label="Save" isDisabled={!dirty || busy} onClick={() => void save()} />
            <Button
              variant="ghost"
              label={diff ? 'Hide diff' : 'Show diff'}
              aria-pressed={!!diff}
              onClick={() => (diff ? closeDiff() : void showDiff(path))}
            />
          </span>
        )}
      </div>
      {path && (
        <div className="editor-crumbs" aria-hidden="true">
          {path.split('/').map((seg, i, all) => (
            <span key={i} className={i === all.length - 1 ? 'crumb-last' : undefined}>
              {i > 0 && <Icon name="chevronRight" />}
              {seg}
            </span>
          ))}
        </div>
      )}
      {error && (
        <p role="alert" className="error editor-error">
          {error}
        </p>
      )}
      {board && path && draft !== undefined ? (
        <Suspense fallback={<p className="muted editor-loading">Loading drawing board…</p>}>
          <ExcalidrawEditor key={path} text={draft} onChange={edit} onSave={() => void save()} />
        </Suspense>
      ) : null}
      {liveNote && !board ? (
        <div className="live-edit-pill" role="status" data-testid="live-edit-pill">
          <span className="live-edit-dot" aria-hidden="true" /> Assistant edited this file
          <span className="live-plus">+{liveNote.added}</span>
          {liveNote.removed ? <span className="live-minus">−{liveNote.removed}</span> : null}
          <button type="button" className="link-btn" onClick={() => void showDiff(path ?? '')}>Show diff</button>
        </div>
      ) : null}
      <div ref={host} className="editor-host" data-testid="editor-host" hidden={board} />
      {!path && (
        <div className="editor-empty">
          <Icon name="logo" />
          <p>Open a file to start editing.</p>
          <ul>
            <li>
              <button type="button" onClick={() => pressKey('p', false)}>
                <span>Quick open</span>
                <kbd>Ctrl+P</kbd>
              </button>
            </li>
            <li>
              <button type="button" onClick={() => pressKey('p', true)}>
                <span>Command palette</span>
                <kbd>Ctrl+Shift+P</kbd>
              </button>
            </li>
          </ul>
        </div>
      )}
      {tabMenu && (
        <ul className="ctx-menu" role="menu" aria-label="Tab actions" style={{ left: tabMenu.x, top: tabMenu.y }}>
          <li role="none"><button type="button" role="menuitem" onClick={() => close(tabMenu.path)}>Close</button></li>
          <li role="none"><button type="button" role="menuitem" onClick={() => closeMany(tabs.filter((t) => t.path !== tabMenu.path).map((t) => t.path))}>Close others</button></li>
          <li role="none"><button type="button" role="menuitem" onClick={() => closeMany(tabs.map((t) => t.path))}>Close all</button></li>
          <li role="none"><button type="button" role="menuitem" onClick={() => copyText(absPath(tabMenu.path))}>Copy path</button></li>
          <li role="none"><button type="button" role="menuitem" onClick={() => copyText(tabMenu.path)}>Copy relative path</button></li>
        </ul>
      )}
      {diff && (
        <section className="diff" aria-label={`Git diff for ${diff.path}`}>
          <DiffHunks useWs={useWs} />
          {diff.truncated && <p className="muted">Diff truncated.</p>}
        </section>
      )}
    </div>
  );
}

/** The diff, split into changes; each unstaged change can be undone on its own. Diff text is shown as plain text only. */
function DiffHunks({ useWs }: { useWs: WorkspaceStore }) {
  const diff = useWs((s) => s.diff);
  const staged = useWs((s) => s.diffStaged);
  const [note, setNote] = useState<string | null>(null);
  if (!diff) return null;
  if (!diff.diff) return <pre data-testid="git-diff">No changes against HEAD.</pre>;
  const { head, hunks } = parseHunks(diff.diff);
  return (
    <div data-testid="git-diff" className="diff-hunks">
      {head ? <pre className="diff-head">{head}</pre> : null}
      {hunks.map((h, i) => (
        <div key={`${i}:${h.newStart}`} className="diff-hunk">
          {!staged && !diff.truncated ? (
            <button type="button" className="btn small ghost diff-revert" title="Put this change back to how it was in the last commit" onClick={async () => setNote(await useWs.getState().revertHunk(i))}>
              Revert this change
            </button>
          ) : null}
          <pre>{h.text}</pre>
        </div>
      ))}
      {note ? <p className="small proof-error" role="alert">{note}</p> : null}
    </div>
  );
}
