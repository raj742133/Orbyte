// Editor-side extensions (see shared/extensions.ts): React snippets, Auto Rename Tag, Path IntelliSense, Tailwind class
// suggestions and Error Lens. Providers are registered once for all editors and check their switch on every call, so
// turning an extension off takes effect at once. File contents are untrusted: nothing here runs or fetches anything.
import * as monaco from './monaco';
import { extOn, onExtensionsChanged } from './extensions-state';
import { CLASS_CONTEXT, PATH_RE, REACT_SNIPPETS, matchingTag, resolveTypedDir, tailwindClasses } from './editor-ext-data';
export { matchingTag, resolveTypedDir, tailwindClasses, REACT_SNIPPETS } from './editor-ext-data';

type Monaco = typeof monaco;
const JS_LANGS = ['javascript', 'typescript'];
const TAG_LANGS = ['html', 'xml', 'javascript', 'typescript'];
const CLASS_LANGS = ['html', 'javascript', 'typescript', 'css', 'scss'];

type Lister = (dir: string) => Promise<{ name: string; kind: string }[]>;
let lister: Lister | null = null;
/** The focused editor's project sets how to list a folder (workspace:list). */
export function setPathLister(fn: Lister | null): void {
  lister = fn;
}
// ---------------------------------------------------------------- registration
let registered = false;
export function registerEditorExtensions(m: Monaco = monaco): void {
  if (registered) return;
  registered = true;

  for (const lang of JS_LANGS) {
    m.languages.registerCompletionItemProvider(lang, {
      provideCompletionItems(model, position) {
        if (!extOn('reactSnippets')) return { suggestions: [] };
        const word = model.getWordUntilPosition(position);
        const range = new m.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn);
        return {
          suggestions: REACT_SNIPPETS.map((s) => ({
            label: { label: s.prefix, description: s.label },
            kind: m.languages.CompletionItemKind.Snippet,
            insertText: s.body,
            insertTextRules: m.languages.CompletionItemInsertTextRule.InsertAsSnippet,
            documentation: s.label,
            detail: 'ES7+ React/Redux snippet',
            range,
            sortText: `~${s.prefix}`,
          })),
        };
      },
    });
  }

  for (const lang of TAG_LANGS) {
    m.languages.registerLinkedEditingRangeProvider(lang, {
      provideLinkedEditingRanges(model, position) {
        if (!extOn('autoRenameTag')) return null;
        const pair = matchingTag(model.getValue(), model.getOffsetAt(position));
        if (!pair) return null;
        const toRange = ([a, b]: [number, number]) => {
          const s = model.getPositionAt(a);
          const e = model.getPositionAt(b);
          return new m.Range(s.lineNumber, s.column, e.lineNumber, e.column);
        };
        return { ranges: [toRange(pair[0]), toRange(pair[1])], wordPattern: /[A-Za-z][\w.:-]*/ };
      },
    });
  }

  m.languages.registerCompletionItemProvider('*', {
    triggerCharacters: ['/', '.'],
    async provideCompletionItems(model, position) {
      if (!extOn('pathIntellisense') || !lister) return { suggestions: [] };
      const before = model.getLineContent(position.lineNumber).slice(0, position.column - 1);
      const hit = PATH_RE.exec(before);
      if (!hit) return { suggestions: [] };
      const typed = hit[2]!;
      const filePath = decodeURIComponent(model.uri.path).replace(/^\//, '');
      const dir = resolveTypedDir(filePath, typed);
      if (dir === null) return { suggestions: [] };
      const entries = await lister(dir).catch(() => []);
      const partial = typed.slice(typed.lastIndexOf('/') + 1);
      const range = new m.Range(position.lineNumber, position.column - partial.length, position.lineNumber, position.column);
      return {
        suggestions: entries
          .filter((e) => e.name !== '.git' && e.name !== 'node_modules')
          .map((e) => ({
            label: e.kind === 'dir' ? `${e.name}/` : e.name,
            kind: e.kind === 'dir' ? m.languages.CompletionItemKind.Folder : m.languages.CompletionItemKind.File,
            insertText: e.kind === 'dir' ? `${e.name}/` : e.name,
            detail: 'Path IntelliSense',
            range,
            sortText: `${e.kind === 'dir' ? 0 : 1}${e.name}`,
            ...(e.kind === 'dir' ? { command: { id: 'editor.action.triggerSuggest', title: 'Suggest' } } : {}),
          })),
      };
    },
  });

  for (const lang of CLASS_LANGS) {
    m.languages.registerCompletionItemProvider(lang, {
      triggerCharacters: [' ', '"', "'", '`', '-', ':'],
      provideCompletionItems(model, position) {
        if (!extOn('tailwind')) return { suggestions: [] };
        const before = model.getLineContent(position.lineNumber).slice(0, position.column - 1);
        const ctx = CLASS_CONTEXT.exec(before);
        if (!ctx) return { suggestions: [] };
        const token = ctx[1]!.split(/\s+/).pop() ?? '';
        const variant = token.slice(0, token.lastIndexOf(':') + 1); // hover:, md:, dark:
        const range = new m.Range(position.lineNumber, position.column - token.length + variant.length, position.lineNumber, position.column);
        return {
          suggestions: tailwindClasses().map((c) => ({
            label: c.label,
            kind: c.color ? m.languages.CompletionItemKind.Color : m.languages.CompletionItemKind.Constant,
            insertText: c.label,
            detail: c.color ?? 'Tailwind CSS',
            documentation: c.color,
            range,
          })),
        };
      },
    });
  }
}

// ---------------------------------------------------------------- Error Lens
/** Shows each error/warning message at the end of its line in `editor` while the Error Lens extension is on. */
export function attachErrorLens(editor: monaco.editor.IStandaloneCodeEditor, m: Monaco = monaco): { dispose(): void } {
  const deco = editor.createDecorationsCollection();
  const refresh = () => {
    const model = editor.getModel();
    if (!model || !extOn('errorLens')) return deco.clear();
    const markers = m.editor.getModelMarkers({ resource: model.uri }).filter((mk) => mk.severity >= m.MarkerSeverity.Warning);
    const byLine = new Map<number, (typeof markers)[number]>();
    for (const mk of markers) {
      const cur = byLine.get(mk.startLineNumber);
      if (!cur || mk.severity > cur.severity) byLine.set(mk.startLineNumber, mk);
    }
    deco.set(
      [...byLine.values()].slice(0, 500).map((mk) => {
        const line = Math.min(mk.startLineNumber, model.getLineCount());
        const col = model.getLineMaxColumn(line);
        const err = mk.severity === m.MarkerSeverity.Error;
        const text = mk.message.replace(/\s+/g, ' ').slice(0, 200);
        return {
          range: new m.Range(line, col, line, col),
          options: {
            after: { content: `    ${text}`, inlineClassName: err ? 'errlens-text errlens-error' : 'errlens-text errlens-warning' },
            isWholeLine: false,
            className: undefined,
            linesDecorationsClassName: err ? 'errlens-gutter-error' : 'errlens-gutter-warning',
          },
        };
      }),
    );
  };
  const a = m.editor.onDidChangeMarkers(refresh);
  const b = editor.onDidChangeModel(refresh);
  const c = onExtensionsChanged(refresh);
  refresh();
  return {
    dispose() {
      a.dispose();
      b.dispose();
      c();
      deco.clear();
    },
  };
}

// ---------------------------------------------------------------- GitLens inline blame
type Blame = { author: string; date: string; summary: string; short: string; uncommitted: boolean } | null;

/** "3 days ago" style age. Pure. */
export function ago(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  const units: [number, string][] = [[31536000, 'year'], [2592000, 'month'], [604800, 'week'], [86400, 'day'], [3600, 'hour'], [60, 'minute']];
  for (const [n, name] of units) if (s >= n) { const v = Math.floor(s / n); return `${v} ${name}${v === 1 ? '' : 's'} ago`; }
  return 'just now';
}

/** Shows who last changed the cursor's line at its end while GitLens is on. The blame is fetched after the cursor rests. */
export function attachBlame(editor: monaco.editor.IStandaloneCodeEditor, fetchBlame: (path: string, line: number) => Promise<Blame>, m: Monaco = monaco): { dispose(): void } {
  const deco = editor.createDecorationsCollection();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let seq = 0;
  const update = () => {
    clearTimeout(timer);
    deco.clear();
    const model = editor.getModel();
    const pos = editor.getPosition();
    if (!model || !pos || !extOn('gitlens')) return;
    const path = decodeURIComponent(model.uri.path).replace(/^\//, '');
    const line = pos.lineNumber;
    const mine = ++seq;
    timer = setTimeout(async () => {
      const b = await fetchBlame(path, line).catch(() => null);
      if (mine !== seq || !b || editor.getModel() !== model || model.isDisposed()) return;
      const col = model.getLineMaxColumn(line);
      const text = b.uncommitted ? 'You, not committed yet' : `${b.author}, ${ago(b.date)} • ${b.summary}`;
      deco.set([{ range: new m.Range(line, col, line, col), options: { after: { content: `      ${text.slice(0, 160)}`, inlineClassName: 'gitlens-blame' }, hoverMessage: { value: b.uncommitted ? 'Not committed yet' : `**${b.short}** ${b.author}, ${new Date(b.date).toLocaleString()}\n\n${b.summary}` } } }]);
    }, 350);
  };
  const a = editor.onDidChangeCursorPosition(update);
  const b = editor.onDidChangeModel(update);
  const c = onExtensionsChanged(update);
  return {
    dispose() {
      clearTimeout(timer);
      a.dispose();
      b.dispose();
      c();
      deco.clear();
    },
  };
}

// ---------------------------------------------------------------- Copilot (Alt+\), Continue and Cline menu items
type Pending = { uri: string; version: number; line: number; column: number; text: string };
let pending: Pending | null = null;
let inlineRegistered = false;

/**
 * Alt+\ asks for one suggestion at the cursor (Copilot extension); it shows as ghost text, Tab accepts, Esc dismisses.
 * The right-click items put the selection into this project's chat (Continue: ask, Cline: fix with the agent).
 */
export function attachAiActions(
  editor: monaco.editor.IStandaloneCodeEditor,
  deps: {
    complete: (path: string, before: string, after: string) => Promise<{ text: string } | { error: string }>;
    ask: (path: string, start: number, end: number, fix: boolean) => void;
    notify: (message: string) => void;
  },
  m: Monaco = monaco,
): { dispose(): void } {
  if (!inlineRegistered) {
    inlineRegistered = true;
    m.languages.registerInlineCompletionsProvider('*', {
      provideInlineCompletions(model, position) {
        const p = pending;
        if (!p || p.uri !== model.uri.toString() || p.version !== model.getVersionId() || p.line !== position.lineNumber || p.column !== position.column) return { items: [] };
        return { items: [{ insertText: p.text, range: new m.Range(p.line, p.column, p.line, p.column) }] };
      },
      disposeInlineCompletions() {},
    });
  }
  editor.updateOptions({ inlineSuggest: { enabled: true } });
  const pathOf = () => {
    const model = editor.getModel();
    return model ? decodeURIComponent(model.uri.path).replace(/^\//, '') : null;
  };
  const copilot = editor.createContextKey('orbyteCopilot', extOn('copilot'));
  const cont = editor.createContextKey('orbyteContinue', extOn('continue'));
  const cline = editor.createContextKey('orbyteCline', extOn('cline'));
  const off = onExtensionsChanged(() => {
    copilot.set(extOn('copilot'));
    cont.set(extOn('continue'));
    cline.set(extOn('cline'));
  });
  let busy = false;
  const suggest = editor.addAction({
    id: 'orbyte.inlineSuggest',
    label: 'Suggest code here (Claude)',
    keybindings: [m.KeyMod.Alt | m.KeyCode.Backslash],
    precondition: 'orbyteCopilot',
    run: async (ed) => {
      const model = ed.getModel();
      const pos = ed.getPosition();
      const path = pathOf();
      if (!model || !pos || !path || busy) return;
      busy = true;
      const offset = model.getOffsetAt(pos);
      const all = model.getValue();
      const version = model.getVersionId();
      deps.notify('Asking Claude for a suggestion…');
      try {
        const r = await deps.complete(path, all.slice(0, offset), all.slice(offset));
        if ('error' in r) return deps.notify(r.error);
        if (!r.text.trim()) return deps.notify('No suggestion for this spot.');
        const now = ed.getPosition();
        if (model.isDisposed() || model.getVersionId() !== version || !now || !now.equals(pos)) return; // the user moved on
        pending = { uri: model.uri.toString(), version, line: pos.lineNumber, column: pos.column, text: r.text };
        ed.trigger('orbyte', 'editor.action.inlineSuggest.trigger', {});
      } finally {
        busy = false;
      }
    },
  });
  const selection = () => {
    const sel = editor.getSelection();
    if (!sel) return null;
    const end = sel.endColumn === 1 && sel.endLineNumber > sel.startLineNumber ? sel.endLineNumber - 1 : sel.endLineNumber;
    return [sel.startLineNumber, end] as const;
  };
  const ask = editor.addAction({
    id: 'orbyte.askAssistant',
    label: 'Ask the Assistant about this',
    precondition: 'orbyteContinue',
    contextMenuGroupId: '0_orbyte',
    contextMenuOrder: 1,
    run: () => {
      const p = pathOf();
      const s = selection();
      if (p && s) deps.ask(p, s[0], s[1], false);
    },
  });
  const fix = editor.addAction({
    id: 'orbyte.fixWithAgent',
    label: 'Fix with the agent',
    precondition: 'orbyteCline',
    contextMenuGroupId: '0_orbyte',
    contextMenuOrder: 2,
    run: () => {
      const p = pathOf();
      const s = selection();
      if (p && s) deps.ask(p, s[0], s[1], true);
    },
  });
  return {
    dispose() {
      off();
      suggest.dispose();
      ask.dispose();
      fix.dispose();
    },
  };
}
