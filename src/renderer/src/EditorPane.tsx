import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { MarkdownPreview } from './MarkdownPreview';
import { renderCode } from './RichText';
import { GO_PANE_EVENT } from './app-shortcuts';
import { TOGGLE_TERMINAL_EVENT } from './layout-mode';
import { OPEN_ONBOARDING_EVENT } from './Onboarding';
import { GOTO_LINE_EVENT } from './WorkspaceStatus';
import { closeTabs } from './close-tabs';
import { createPortal } from 'react-dom';
import { gutterMarks, parseHunks } from './hunks';
import { Button } from '@astryxdesign/core/Button';
import * as monaco from './monaco';
import { Icon } from './icons';
import { confirmDialog } from './ConfirmDialog';
import { toast } from './Toast';
import type { WorkspaceStore } from './workspace-store';
import { isExcalidrawPath, parseScene } from './excalidraw-scene';
import { insertIntoPrompt } from './projects-context';
import { lineRef } from './intent';
import { parserFor, registerPrettier, setPrettierReader } from './prettier-format';
import { editorSettings, extOn, onEditorSettingsChanged, setEditorSetting, useExt } from './extensions-state';
import type { EditorSettings } from '../../shared/schemas/app';
import { FileViewer } from './FileViewer';
import { EXTENSION_FOR_VIEWER, viewerKind } from './office-parse';
import { EXTENSION_BY_ID } from '../../shared/extensions';
import { attachAiActions, attachBlame, attachErrorLens, registerEditorExtensions, setPathLister } from './editor-extensions';
import { useApi, useProjectId } from './project-api';
import { ProposedDiff } from './ProposedDiff';
import { REVIEW_DIFF_EVENT, type ReviewDiffDetail } from './review-diff';
import { selectionLines, setActiveEditor } from './active-editor';
import type { HighlightRange } from '../../shared/schemas/editor';
import { isHighlightEvent } from './highlights';
import { showEditorAuto } from './show-editor';

// The drawing board is a large bundle: it is only fetched the first time a .excalidraw file is opened.
const ExcalidrawEditor = lazy(() => import('./ExcalidrawEditor'));

const LANG_BY_EXT: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  json: 'json', md: 'markdown', css: 'css', scss: 'scss', html: 'html', htm: 'html',
  py: 'python', rs: 'rust', go: 'go', java: 'java', c: 'c', h: 'c', cpp: 'cpp', cs: 'csharp',
  dart: 'dart', dockerfile: 'dockerfile', sh: 'shell', ps1: 'powershell', yml: 'yaml', yaml: 'yaml', xml: 'xml', sql: 'sql', toml: 'ini', ini: 'ini',
};
/** How long a live-edit highlight stays on screen. */
const LIVE_MS = 12_000;
const langFor = (path: string) => (/(^|\/)(Dockerfile|Containerfile)(\.[\w-]+)?$/.test(path) ? 'dockerfile' : LANG_BY_EXT[path.split('.').pop()?.toLowerCase() ?? ''] ?? 'plaintext');

/** Keeps the open tab in view. A stable function, so it runs only when the active tab changes. */
const showTab = (el: HTMLElement | null) => el?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });

// Monaco keeps its syntax colours; the background is the opaque --surface-0 token (resolved, since Monaco needs hex).
function defineThemes() {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim();
  const bg = v('--code-bg') || v('--surface-0');
  const dark = document.documentElement.getAttribute('data-theme') !== 'light';
  const hex = (name: string, fallback: string) => (/^#[0-9a-f]{6}$/i.test(v(name)) ? v(name) : fallback);
  const added = hex('--status-ok', dark ? '#4ade80' : '#15803d');
  const removed = hex('--status-danger', dark ? '#f87171' : '#b91c1c');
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
        // Faint enough that comments stay readable on a changed line (Monaco's own green is not).
        'diffEditor.insertedLineBackground': `${added}14`,
        'diffEditor.insertedTextBackground': `${added}24`,
        'diffEditor.removedLineBackground': `${removed}14`,
        'diffEditor.removedTextBackground': `${removed}2b`,
        'diffEditorGutter.insertedLineBackground': `${added}24`,
        'diffEditorGutter.removedLineBackground': `${removed}24`,
      }
    : {};
  // Syntax colours come from the theme's own tokens (vs-dark / vs supply the rest).
  const hue = (name: string, fallback: string) => hex(name, fallback).slice(1);
  const rules = [
    { token: 'comment', foreground: hue('--syntax-comment', dark ? '#7d8ba6' : '#5f6b80'), fontStyle: 'italic' },
    { token: 'keyword', foreground: hue('--syntax-keyword', dark ? '#c4a1ff' : '#6d3fd1') },
    { token: 'string', foreground: hue('--syntax-string', dark ? '#8fe0b0' : '#17743c') },
    { token: 'number', foreground: hue('--syntax-number', dark ? '#ffc27a' : '#b45309') },
    { token: 'type', foreground: hue('--syntax-type', dark ? '#7fd1ff' : '#0b6aa8') },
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

/** Monaco options from Settings > Editor. */
const monacoOptions = (st: EditorSettings): monaco.editor.IEditorOptions & monaco.editor.IGlobalEditorOptions => ({
  wordWrap: st.wordWrap ? 'on' : 'off',
  minimap: { enabled: st.minimap },
  fontSize: st.fontSize,
  tabSize: st.tabSize,
  stickyScroll: { enabled: st.stickyScroll },
});

type MdMode = 'source' | 'split' | 'preview';
const MD_MODE_KEY = 'orbyte:md-mode';

export function EditorPane({ useWs }: { useWs: WorkspaceStore }) {
  const host = useRef<HTMLDivElement>(null);
  const closeRef = useRef<(p: string) => void | Promise<void>>(() => {});
  // highlight_code: agent highlights per file (validated in main and again here). Labels are plain text.
  const [highlights, setHighlights] = useState<Record<string, HighlightRange[]>>({});
  const clearHighlightsRef = useRef<(p?: string) => void>(() => {});
  clearHighlightsRef.current = (p) =>
    setHighlights((cur) => {
      if (p === undefined) return Object.keys(cur).length ? {} : cur;
      if (!(p in cur)) return cur;
      const next = { ...cur };
      delete next[p];
      return next;
    });
  const projectIdRef = useRef(useProjectId());
  const mentionRef = useRef<(path: string, lines: { startLine: number; endLine: number } | null) => void>(() => {});
  const editor = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const hasFolder = useWs((s) => !!s.info);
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
  // File viewers (Images, Excel, Word, PowerPoint, Jupyter extensions). Binary files always use the viewer; text ones
  // (CSV, SVG, notebooks) open in it with a Show source toggle.
  const vKind = path ? viewerKind(path) : null;
  const vOn = useExt(vKind ? EXTENSION_FOR_VIEWER[vKind] : 'images');
  const isBinary = useWs((s) => !!s.file?.binary);
  const viewer = !!vKind && (isBinary || (vOn && !asText));
  // Markdown files: Source, Split (editor and preview side by side) or Preview; the choice is remembered.
  const isMd = !!path && /\.(md|markdown|mdx)$/i.test(path) && !viewer && !board;
  const [mdMode, setMdModeState] = useState<MdMode>(() => {
    const v = localStorage.getItem(MD_MODE_KEY);
    return v === 'split' || v === 'preview' ? v : 'source';
  });
  const setMdMode = (m: MdMode) => {
    setMdModeState(m);
    try {
      localStorage.setItem(MD_MODE_KEY, m);
    } catch {
      /* storage can be blocked */
    }
  };
  const mdShown = isMd && mdMode !== 'source';
  const hideEditor = board || viewer;
  const hideHost = hideEditor || (isMd && mdMode === 'preview');
  const dirty = useWs((s) => !!s.file && s.file.draft !== s.file.content);
  const busy = useWs((s) => s.busy);
  const diskChanged = useWs((s) => !!s.file && s.diskChanged.includes(s.file.path));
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
  /** Closes tabs; any with unsaved edits get one Save / Discard / Cancel prompt (close-tabs.ts). */
  const closeMany = (paths: string[]) => void closeTabs(useWs, paths);
  const close = (p: string) => closeTabs(useWs, [p]);

  const mdApi = useApi();
  const extApi = useApi();
  const extApiRef = useRef(extApi);
  extApiRef.current = extApi;
  // One editor instance for the pane's lifetime.
  useEffect(() => {
    const ed = monaco.editor.create(host.current!, {
      automaticLayout: true,
      ...monacoOptions(editorSettings()),
      mouseWheelZoom: true,
      overviewRulerBorder: false,
      overviewRulerLanes: 0,
      hideCursorInOverviewRuler: true,
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim() || undefined,
      theme: themeName(),
      readOnly: true,
      // No network-backed or code-executing features: links are not opened from the editor.
      links: false,
    });
    ed.onDidChangeModelContent((ev) => {
      edit(ed.getValue());
      // A user edit (not a reload: setValue is a flush) clears the agent's changed-lines marks.
      if (!ev.isFlush && useWs.getState().live?.path === useWs.getState().file?.path) useWs.getState().dismissLive();
      // An edit (by the user, or the file changing on disk) makes the agent's line highlights stale: drop them for this file.
      const p = useWs.getState().file?.path;
      if (p) clearHighlightsRef.current(p);
    });
    // Ctrl+S: Prettier formats first when its extension is on and it handles the file type (format on save).
    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      const p = useWs.getState().file?.path;
      const fmt = p && extOn('prettier') && parserFor(p) ? ed.getAction('editor.action.formatDocument')?.run() : undefined;
      void Promise.resolve(fmt)
        .catch(() => undefined)
        .then(() => useWs.getState().save())
        .then(() => lintNow());
    });
    // ESLint extension: after each save, the project's own ESLint checks the file; its problems become editor markers
    // (and so show in Problems and Error Lens). Off by default: it runs code from the project.
    const lintNow = async () => {
      const model = ed.getModel();
      const p = useWs.getState().file?.path;
      if (!model || !p) return;
      if (!extOn('eslint') || !/\.(m|c)?(j|t)sx?$/i.test(p)) return monaco.editor.setModelMarkers(model, 'eslint', []);
      const r = await extApiRef.current.lint.eslint({ path: p, text: model.getValue() });
      if (model.isDisposed() || !r.ok || !r.data.available) return;
      monaco.editor.setModelMarkers(
        model,
        'eslint',
        r.data.problems.map((x) => ({
          startLineNumber: x.line,
          startColumn: x.column,
          endLineNumber: x.endLine,
          endColumn: x.endColumn,
          severity: x.severity === 2 ? monaco.MarkerSeverity.Error : monaco.MarkerSeverity.Warning,
          message: x.message,
          source: 'eslint',
          ...(x.ruleId ? { code: x.ruleId } : {}),
        })),
      );
    };
    ed.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.KeyZ, () => void setEditorSetting({ wordWrap: !editorSettings().wordWrap }));
    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyT, () => void useWs.getState().reopenClosed());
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
    // Ctrl+Alt+K: @-mention the file (and selected lines) in the connected Claude Code terminal session (IDE bridge).
    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.KeyK, () => {
      const p = useWs.getState().file?.path;
      if (p) mentionRef.current(p, selectionLines(ed.getSelection()));
    });
    ed.onDidChangeCursorPosition((e) => setCursor(e.position.lineNumber, e.position.column));
    // "Include open file": publish the open file and its selected lines for this project's composer.
    const publish = () => {
      const p = useWs.getState().file?.path;
      setActiveEditor(projectIdRef.current, p ? { path: p, ...(selectionLines(ed.getSelection()) ?? {}) } : null);
    };
    ed.onDidChangeCursorSelection(publish);
    ed.onDidChangeModel(publish);
    editor.current = ed;
    // Extensions (editor-extensions.ts): providers are global; Error Lens and linked editing are per editor. The path
    // lister follows the focused editor, so Path IntelliSense lists this project's folders.
    // Settings > Editor apply live; auto-save writes a second after typing stops, or when the editor loses focus.
    const offSettings = onEditorSettingsChanged((st) => ed.updateOptions(monacoOptions(st)));
    let saveTimer: ReturnType<typeof setTimeout> | undefined;
    const autoSave = () => {
      const f = useWs.getState().file;
      if (f && !f.binary && f.draft !== f.content && !useWs.getState().diskChanged.includes(f.path)) void useWs.getState().save();
    };
    const typed = ed.onDidChangeModelContent((ev) => {
      if (ev.isFlush || editorSettings().autoSave !== 'afterDelay') return;
      clearTimeout(saveTimer);
      saveTimer = setTimeout(autoSave, 1000);
    });
    const blurred = ed.onDidBlurEditorText(() => {
      if (editorSettings().autoSave === 'onFocusChange') autoSave();
    });
    registerEditorExtensions();
    registerPrettier();
    const gotoLine = () => {
      ed.focus();
      void ed.getAction('editor.action.gotoLine')?.run();
    };
    window.addEventListener(GOTO_LINE_EVENT, gotoLine);
    ed.updateOptions({ linkedEditing: true });
    const lens = attachErrorLens(ed);
    const ai = attachAiActions(ed, {
      complete: (p, before, after) =>
        extApiRef.current.ai.complete({ path: p, before, after }).then((r) => (r.ok ? { text: r.data.text } : { error: r.message || 'No suggestion: the request failed.' })),
      ask: (p, start, end, fix) => insertIntoPrompt(projectIdRef.current, `${fix ? 'Fix this: ' : ''}${lineRef(p, start, end)} `),
      notify: (m) => toast(m),
    });
    const blame = attachBlame(ed, (p, line) => extApiRef.current.git.blame({ path: p, line }).then((r) => (r.ok ? r.data : null)));
    const lister = (dir: string) => extApiRef.current.workspace.list({ path: dir }).then((r) => (r.ok ? r.data.entries : []));
    const readText = (rel: string) => extApiRef.current.workspace.read({ path: rel }).then((r) => (r.ok ? r.data.content : null));
    const focus = ed.onDidFocusEditorText(() => {
      setPathLister(lister);
      setPrettierReader(readText);
    });
    const themeObserver = new MutationObserver(() => { defineThemes(); monaco.editor.setTheme(themeName()); });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-design', 'data-palette'] });
    return () => {
      setActiveEditor(projectIdRef.current, null);
      lens.dispose();
      offSettings();
      window.removeEventListener(GOTO_LINE_EVENT, gotoLine);
      clearTimeout(saveTimer);
      typed.dispose();
      blurred.dispose();
      ai.dispose();
      blame.dispose();
      focus.dispose();
      themeObserver.disconnect();
      ed.setModel(null);
      for (const e of models.current.values()) e.model.dispose();
      models.current.clear();
      ed.dispose();
      editor.current = null;
    };
  }, [edit, useWs]);

  closeRef.current = close;

  // editor:highlight from the agent's highlight_code / clear_highlights tools (this project only).
  const hlApi = useApi();
  useEffect(() => {
    const off = hlApi.events?.on('editor:highlight', (raw) => {
      // Main validated it with EditorHighlightEvent; re-check the shape here without pulling zod into the renderer.
      const e = isHighlightEvent(raw) ? raw : null;
      if (!e || e.projectId !== projectIdRef.current) return;
      if (e.clear) return clearHighlightsRef.current(e.path);
      if (!e.path) return;
      const p = e.path;
      // open_file without lines: just open it. Either way the Agent layout brings its Code tab forward (focus stays in the chat).
      if (!e.ranges.length) {
        if (e.open) void useWs.getState().openFile(p).then(() => showEditorAuto(projectIdRef.current));
        return;
      }
      setHighlights((cur) => ({ ...cur, [p]: e.ranges }));
      void useWs.getState().openAt(p, e.ranges[0]!.startLine).then(() => showEditorAuto(projectIdRef.current));
    });
    return () => off?.();
  }, [hlApi, useWs]);

  mentionRef.current = (p, lines) =>
    void Promise.resolve(hlApi.ide?.atMention({ projectId: projectIdRef.current, path: p, ...(lines ?? {}) }))
      .then((r) => toast(r?.ok && r.data.sent > 0 ? 'Sent to Claude Code.' : 'No Claude Code session is connected. Run claude in an Orbyte terminal.'))
      .catch(() => undefined);

  // "Review in editor" from a pending patch card of this project: show the proposed change as a read-only diff.
  const [review, setReview] = useState<ReviewDiffDetail | null>(null);
  useEffect(() => {
    const h = (e: Event) => {
      const d = (e as CustomEvent<ReviewDiffDetail>).detail;
      if (d && d.projectId === projectIdRef.current) setReview(d);
    };
    window.addEventListener(REVIEW_DIFF_EVENT, h);
    return () => window.removeEventListener(REVIEW_DIFF_EVENT, h);
  }, []);

  // Claude Code in Orbyte's terminal proposed an edit (IDE bridge openDiff): show it in the same review, this project only.
  // When it goes away (decided, answered in the terminal, CLI gone) the next waiting one for this project is shown.
  useEffect(() => {
    const show = (d: { id: string; projectId: string; path: string }) =>
      setReview({ projectId: d.projectId, taskId: '', patchId: d.id, path: d.path, source: 'ide' });
    const showNext = () =>
      void Promise.resolve(hlApi.ide?.pending())
        .then((r) => {
          const next = r?.ok ? r.data.find((d) => d.projectId === projectIdRef.current) : undefined;
          if (next) setReview((cur) => cur ?? { projectId: next.projectId, taskId: '', patchId: next.id, path: next.path, source: 'ide' });
        })
        .catch(() => undefined);
    const off = hlApi.events?.on('ide:diff', (e) => {
      if (e.kind === 'open') {
        if (e.diff.projectId === projectIdRef.current) {
          show(e.diff);
          showEditorAuto(projectIdRef.current); // the review lives in the editor: bring the Code tab forward in the Agent layout
        }
        return;
      }
      if (e.projectId !== projectIdRef.current) return;
      setReview((cur) => (cur?.source === 'ide' && cur.patchId === e.id ? null : cur));
      showNext();
    });
    showNext(); // ones that arrived before this pane mounted
    return () => off?.();
  }, [hlApi]);

  // One model per open tab, kept while the tab is open, so undo history, scroll, selection and folds survive switching
  // tabs. Each tab's view state is saved when it is left and restored when it is shown again.
  const models = useRef(new Map<string, { model: monaco.editor.ITextModel; view: monaco.editor.ICodeEditorViewState | null }>());
  useEffect(() => {
    const ed = editor.current;
    const f = useWs.getState().file;
    if (!ed) return;
    const old = ed.getModel();
    if (f && old && path === f.path && old.uri.path === modelUri(f.path)) {
      // Same file: only replace the text when it was changed from outside (agent patch, reload), never on a save.
      // An edit operation (not setValue) keeps the change undoable.
      if (old.getValue() !== f.draft) old.pushEditOperations([], [{ range: old.getFullModelRange(), text: f.draft }], () => null);
      return;
    }
    if (old) {
      const entry = [...models.current.values()].find((e) => e.model === old);
      if (entry) entry.view = ed.saveViewState();
    }
    if (f) {
      let entry = models.current.get(f.path);
      if (!entry || entry.model.isDisposed()) {
        const uri = monaco.Uri.from({ scheme: 'orbyte', path: modelUri(f.path) });
        monaco.editor.getModel(uri)?.dispose();
        const model = monaco.editor.createModel(f.draft, langFor(f.path), uri);
        model.setEOL(f.eol === 'crlf' ? monaco.editor.EndOfLineSequence.CRLF : monaco.editor.EndOfLineSequence.LF);
        entry = { model, view: null };
        models.current.set(f.path, entry);
      } else if (entry.model.getValue() !== f.draft) {
        entry.model.pushEditOperations([], [{ range: entry.model.getFullModelRange(), text: f.draft }], () => null);
      }
      ed.setModel(entry.model);
      if (entry.view) ed.restoreViewState(entry.view);
      const pos = ed.getPosition();
      if (pos) setCursor(pos.lineNumber, pos.column); // the status bar shows this file's position, not the last one's
      ed.updateOptions({ readOnly: false });
    } else {
      ed.setModel(null);
      ed.updateOptions({ readOnly: true });
    }
  }, [path, fileHash, useWs]);
  // A closed tab's model is dropped (and a renamed file gets a fresh one).
  useEffect(() => {
    const open = new Set(tabs.map((t) => t.path));
    for (const [p, e] of models.current) {
      if (open.has(p)) continue;
      if (editor.current?.getModel() === e.model) editor.current.setModel(null);
      e.model.dispose();
      models.current.delete(p);
    }
  }, [tabs]);

  // Search results: move the caret to the requested line once the right model is showing.
  useEffect(() => {
    const ed = editor.current;
    if (!ed || !reveal || reveal.path !== path) return;
    const line = Math.min(reveal.line, ed.getModel()?.getLineCount() ?? 1);
    ed.setPosition({ lineNumber: line, column: 1 });
    ed.revealLineInCenter(line);
    ed.focus();
  }, [reveal, path]);

  // Git change markers, always on: lines added, changed or deleted since the index, refreshed on save and on window focus.
  const gitApi = useApi();
  useEffect(() => {
    const ed = editor.current;
    if (!ed || !path) return;
    let col: monaco.editor.IEditorDecorationsCollection | null = null;
    let stale = false;
    const load = async () => {
      const r = await Promise.resolve(gitApi.git?.diff({ path })).catch(() => null);
      if (stale || !r?.ok || ed.getModel() == null) return;
      const max = ed.getModel()!.getLineCount();
      const g = gutterMarks(r.data.diff);
      const mk = (lines: number[], cls: string) => lines.filter((l) => l <= max).map((l) => ({ range: new monaco.Range(l, 1, l, 1), options: { linesDecorationsClassName: cls } }));
      const marks = [...mk(g.added, 'git-added-gutter'), ...mk(g.modified, 'git-modified-gutter'), ...mk(g.deleted, 'git-deleted-gutter')];
      if (col) col.set(marks);
      else col = ed.createDecorationsCollection(marks);
    };
    void load();
    window.addEventListener('focus', load);
    return () => {
      stale = true;
      window.removeEventListener('focus', load);
      col?.clear();
    };
  }, [path, fileHash, gitApi]);

  // Live edit: mark the lines the assistant just changed in this file, scroll to the first one, and fade the marks after a while.
  const [liveNote, setLiveNote] = useState<{ added: number; removed: number } | null>(null);
  useEffect(() => {
    const ed = editor.current;
    const model = ed?.getModel();
    if (!ed || !model || !live || live.path !== path || (!live.sticky && Date.now() - live.n > LIVE_MS)) return setLiveNote(null);
    const max = model.getLineCount();
    const marks: monaco.editor.IModelDeltaDecoration[] = [
      ...live.changes.added.filter((l) => l <= max).map((l) => ({ range: new monaco.Range(l, 1, l, 1), options: { isWholeLine: true, className: 'live-added-line', linesDecorationsClassName: 'live-added-gutter' } })),
      ...live.changes.removed.filter((l) => l <= max).map((l) => ({ range: new monaco.Range(l, 1, l, 1), options: { linesDecorationsClassName: 'live-removed-gutter' } })),
    ];
    const col = ed.createDecorationsCollection(marks);
    setLiveNote({ added: live.changes.added.length, removed: live.changes.removed.length });
    const first = live.changes.added[0] ?? live.changes.removed[0];
    if (first && first <= max) ed.revealLineInCenterIfOutsideViewport(first);
    // An agent's edit stays marked until the user edits the file or dismisses it; other outside changes fade.
    const t = live.sticky ? null : setTimeout(() => { col.clear(); setLiveNote(null); }, Math.max(500, LIVE_MS - (Date.now() - live.n)));
    return () => { if (t) clearTimeout(t); col.clear(); };
  }, [live, path, fileHash]);

  // Agent highlights for the file on screen: whole-line tint, a gutter bar, and the label after the first line of each range.
  const shown = path ? highlights[path] : undefined;
  useEffect(() => {
    const ed = editor.current;
    const model = ed?.getModel();
    if (!ed || !model || !shown?.length) return;
    const max = model.getLineCount();
    const marks: monaco.editor.IModelDeltaDecoration[] = [];
    for (const r of shown) {
      if (r.startLine > max) continue;
      const end = Math.min(r.endLine, max);
      marks.push({ range: new monaco.Range(r.startLine, 1, end, 1), options: { isWholeLine: true, className: 'agent-highlight-line', linesDecorationsClassName: 'agent-highlight-gutter' } });
    }
    const first = shown[0];
    if (first && first.startLine <= max) ed.revealLineInCenterIfOutsideViewport(first.startLine);
    const col = ed.createDecorationsCollection(marks);
    return () => col.clear();
  }, [shown, path, fileHash]);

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
                  ref={active ? showTab : undefined}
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
            {vKind && !isBinary && vOn ? <Button variant="ghost" label={asText ? 'Show preview' : 'Show source'} aria-pressed={asText} onClick={() => setAsText((v) => !v)} /> : null}
            {isMd ? (
              <span className="seg md-mode" role="radiogroup" aria-label="Markdown view">
                {(['source', 'split', 'preview'] as const).map((m) => (
                  <button key={m} type="button" role="radio" aria-checked={mdMode === m} className="seg-btn" onClick={() => setMdMode(m)}>
                    {m === 'source' ? 'Source' : m === 'split' ? 'Split' : 'Preview'}
                  </button>
                ))}
              </span>
            ) : null}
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
      {path && diskChanged ? (
        <div role="alert" className="disk-banner" data-testid="disk-changed">
          <span>
            <strong>{path.split('/').pop()}</strong> changed on disk while you had unsaved edits.
          </span>
          <button type="button" className="btn small" onClick={() => void useWs.getState().reloadFromDisk(path)}>
            Reload from disk
          </button>
          <button type="button" className="btn small primary" onClick={() => void useWs.getState().keepMine(path)}>
            Keep my edits
          </button>
        </div>
      ) : null}
      {board && path && draft !== undefined ? (
        <Suspense fallback={<p className="muted editor-loading">Loading the board…</p>}>
          <ExcalidrawEditor key={path} text={draft} onChange={edit} onSave={() => void save()} />
        </Suspense>
      ) : null}
      {viewer && path && vKind ? (
        vOn ? (
          <FileViewer key={path} path={path} kind={vKind} text={isBinary ? undefined : draft} />
        ) : (
          <p className="muted viewer-msg" data-testid="viewer-off">
            This file needs the {EXTENSION_BY_ID[EXTENSION_FOR_VIEWER[vKind]].name} extension. Turn it on in Extensions to view it here.
          </p>
        )
      ) : null}
      {liveNote && !board ? (
        <div className="live-edit-pill" role="status" data-testid="live-edit-pill">
          <span className="live-edit-dot" aria-hidden="true" /> Assistant edited this file
          <span className="live-plus">+{liveNote.added}</span>
          {liveNote.removed ? <span className="live-minus">−{liveNote.removed}</span> : null}
          <button type="button" className="link-btn" onClick={() => void showDiff(path ?? '')}>Show diff</button>
          <button type="button" className="link-btn" data-testid="live-edit-dismiss" onClick={() => useWs.getState().dismissLive()}>Dismiss</button>
        </div>
      ) : null}
      {shown?.length && !board && path ? (
        <div className="agent-highlight-pill" role="status" data-testid="agent-highlight-pill">
          <span>
            Agent highlighted {shown.length} range{shown.length === 1 ? '' : 's'}
          </span>
          {/* Labels are untrusted model text: plain text only. Clicking one moves the caret to its lines. */}
          <ul className="agent-highlight-labels" aria-label="Highlighted ranges">
            {shown.map((r, i) => (
              <li key={i}>
                <button
                  type="button"
                  className="link-btn agent-highlight-label"
                  onClick={() => {
                    const ed = editor.current;
                    if (!ed) return;
                    ed.revealLineInCenter(r.startLine);
                    ed.setPosition({ lineNumber: r.startLine, column: 1 });
                    ed.focus();
                  }}
                >
                  L{r.startLine}
                  {r.endLine !== r.startLine ? `–${r.endLine}` : ''}
                  {r.label ? ` ${r.label}` : ''}
                </button>
              </li>
            ))}
          </ul>
          <button type="button" className="link-btn" onClick={() => clearHighlightsRef.current(path)}>
            Clear
          </button>
        </div>
      ) : null}
      <div className="editor-split" data-md={mdShown ? mdMode : undefined} hidden={hideEditor}>
        <div ref={host} className="editor-host" data-testid="editor-host" hidden={hideHost} />
        {mdShown && path ? (
          <MarkdownPreview
            renderCode={renderCode}
            source={draft ?? ''}
            path={path}
            onOpenFile={(p) => void useWs.getState().openFile(p)}
            onOpenUrl={(url) => {
              void mdApi.web?.go({ input: url });
              window.dispatchEvent(new CustomEvent(GO_PANE_EVENT, { detail: { area: 'browser' } }));
            }}
          />
        ) : null}
      </div>
      {!path && (
        <div className="editor-empty">
          <Icon name="logo" />
          {hasFolder ? (
            <>
              <p>Pick a file on the left, or start here.</p>
              <ul>
                <li><button type="button" onClick={() => pressKey('p', false)}><span>Go to file</span><kbd>Ctrl+P</kbd></button></li>
                <li><button type="button" onClick={() => pressKey('f', true)}><span>Find in files</span><kbd>Ctrl+Shift+F</kbd></button></li>
                <li><button type="button" onClick={() => window.dispatchEvent(new Event(TOGGLE_TERMINAL_EVENT))}><span>Toggle terminal</span><kbd>Ctrl+`</kbd></button></li>
                <li><button type="button" onClick={() => pressKey('p', true)}><span>All commands</span><kbd>Ctrl+Shift+P</kbd></button></li>
              </ul>
            </>
          ) : (
            <>
              <h2>Build something</h2>
              <p>Open a project folder to edit, run and review it here. An empty folder is fine too.</p>
              <button type="button" className="editor-empty-main" onClick={() => void useWs.getState().openFolder()}><Icon name="folder" /> Choose a folder</button>
              <button type="button" className="editor-empty-link" onClick={() => window.dispatchEvent(new Event(OPEN_ONBOARDING_EVENT))}>Set up Orbyte step by step</button>
            </>
          )}
        </div>
      )}
      {/* Portal: the panel's paint containment would make this fixed menu relative to (and clipped by) the panel. */}
      {tabMenu && createPortal(
        <ul className="ctx-menu" role="menu" aria-label="Tab actions" style={{ left: Math.min(tabMenu.x, window.innerWidth - 200), top: Math.min(tabMenu.y, window.innerHeight - 200) }}>
          <li role="none"><button type="button" role="menuitem" onClick={() => close(tabMenu.path)}>Close</button></li>
          <li role="none"><button type="button" role="menuitem" onClick={() => closeMany(tabs.filter((t) => t.path !== tabMenu.path).map((t) => t.path))}>Close others</button></li>
          <li role="none"><button type="button" role="menuitem" onClick={() => closeMany(tabs.map((t) => t.path))}>Close all</button></li>
          <li role="none"><button type="button" role="menuitem" onClick={() => copyText(absPath(tabMenu.path))}>Copy path</button></li>
          <li role="none"><button type="button" role="menuitem" onClick={() => copyText(tabMenu.path)}>Copy relative path</button></li>
        </ul>,
        document.body,
      )}
      {review ? <ProposedDiff key={review.patchId} review={review} language={langFor(review.path)} theme={themeName()} onClose={() => setReview(null)} onDecided={(d) => {
        // Claude Code writes an accepted edit itself: when it lands, open the file and mark the changed lines.
        if (d === 'approve' && review.source === 'ide') void useWs.getState().expectChange(review.path);
      }} /> : null}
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
      {hunks.map((h, i) => {
        const [at = '', ...body] = h.text.split('\n');
        return (
          <div key={`${i}:${h.newStart}`} className="diff-hunk">
            <div className="diff-hunk-head">
              <code>{at}</code>
              {!staged && !diff.truncated ? (
                <button type="button" className="btn small ghost diff-revert" title="Put this change back to how it was in the last commit" onClick={async () => setNote(await useWs.getState().revertHunk(i))}>
                  Revert this change
                </button>
              ) : null}
            </div>
            <pre>
              {body.map((l, j) => (
                <span key={j} className={l.startsWith('+') ? 'dl-add' : l.startsWith('-') ? 'dl-del' : l.startsWith('\\') ? 'dl-meta' : undefined}>
                  {l || ' '}
                </span>
              ))}
            </pre>
          </div>
        );
      })}
      {note ? <p className="small proof-error" role="alert">{note}</p> : null}
    </div>
  );
}
