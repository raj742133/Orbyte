import { useEffect, useRef } from 'react';
import { Button } from '@astryxdesign/core/Button';
import * as monaco from './monaco';
import { Icon } from './icons';
import type { WorkspaceStore } from './workspace-store';

const LANG_BY_EXT: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  json: 'json', md: 'markdown', css: 'css', scss: 'scss', html: 'html', htm: 'html',
  py: 'python', rs: 'rust', go: 'go', java: 'java', c: 'c', h: 'c', cpp: 'cpp', cs: 'csharp',
  sh: 'shell', ps1: 'powershell', yml: 'yaml', yaml: 'yaml', xml: 'xml', sql: 'sql', toml: 'ini', ini: 'ini',
};
const langFor = (path: string) => LANG_BY_EXT[path.split('.').pop()?.toLowerCase() ?? ''] ?? 'plaintext';

function themeName() {
  return document.documentElement.dataset.theme === 'light' ? 'vs' : 'vs-dark';
}

export function EditorPane({ useWs }: { useWs: WorkspaceStore }) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const path = useWs((s) => s.file?.path);
  const dirty = useWs((s) => !!s.file && s.file.draft !== s.file.content);
  const busy = useWs((s) => s.busy);
  const error = useWs((s) => s.error);
  const diff = useWs((s) => s.diff);
  const { save, edit, showDiff, closeDiff } = useWs.getState();

  // One editor instance for the pane's lifetime.
  useEffect(() => {
    const ed = monaco.editor.create(host.current!, {
      automaticLayout: true,
      minimap: { enabled: false },
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim() || undefined,
      theme: themeName(),
      readOnly: true,
      // No network-backed or code-executing features: links are not opened from the editor.
      links: false,
    });
    ed.onDidChangeModelContent(() => edit(ed.getValue()));
    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => void useWs.getState().save());
    editor.current = ed;
    const themeObserver = new MutationObserver(() => monaco.editor.setTheme(themeName()));
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => {
      themeObserver.disconnect();
      ed.getModel()?.dispose();
      ed.dispose();
      editor.current = null;
    };
  }, [edit, useWs]);

  // Swap the model when a different file is opened.
  useEffect(() => {
    const ed = editor.current;
    const f = useWs.getState().file;
    if (!ed) return;
    const old = ed.getModel();
    if (f) {
      const model = monaco.editor.createModel(f.draft, langFor(f.path));
      model.setEOL(f.eol === 'crlf' ? monaco.editor.EndOfLineSequence.CRLF : monaco.editor.EndOfLineSequence.LF);
      ed.setModel(model);
      ed.updateOptions({ readOnly: false });
    } else {
      ed.setModel(null);
      ed.updateOptions({ readOnly: true });
    }
    old?.dispose();
  }, [path, useWs]);

  return (
    <div className="editor-pane">
      <div className="editor-toolbar">
        {path ? (
          <span className="editor-tab">
            <Icon name="fileCode" />
            <span className="editor-file" title={path}>
              {path.includes('/') && <span className="tab-dir">{path.slice(0, path.lastIndexOf('/') + 1)}</span>}
              {path.slice(path.lastIndexOf('/') + 1)}
              {dirty && (
                <span className="dirty" aria-label="Unsaved changes">
                  {' '}●
                </span>
              )}
            </span>
          </span>
        ) : (
          <span className="editor-file editor-file-empty">Open a file to start editing.</span>
        )}
        {path && (
          <span className="toolbar-actions">
            <Button variant="ghost" label="Save" isDisabled={!dirty || busy} onClick={() => void save()} />
            <button
              type="button"
              className="button ghost"
              aria-pressed={!!diff}
              onClick={() => (diff ? closeDiff() : void showDiff(path))}
            >
              {diff ? 'Hide diff' : 'Show diff'}
            </button>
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
      <div ref={host} className="editor-host" data-testid="editor-host" />
      {diff && (
        <section className="diff" aria-label={`Git diff for ${diff.path}`}>
          <pre data-testid="git-diff">{diff.diff || 'No changes against HEAD.'}</pre>
          {diff.truncated && <p className="muted">Diff truncated.</p>}
        </section>
      )}
    </div>
  );
}
