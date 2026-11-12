// Static preview of the open HTML/SVG file. The page is untrusted content (project rule 7), so it renders in a
// fully sandboxed iframe: no scripts, no same-origin, no forms, no navigation. The app CSP also blocks network.
// Inline CSS and data: images work; JavaScript pages need a real browser.
import type { WorkspaceStore } from './workspace-store';
import { LivePreviewPanel } from './LivePreviewPanel';
import { ProofPanel } from './ProofPanel';
import { SkillsPanel } from './SkillsPanel';

const PREVIEWABLE = /\.(html?|svg)$/i;

export function PreviewPane({ useWs }: { useWs: WorkspaceStore }) {
  const file = useWs((s) => s.file);
  const tab = useWs((s) => s.tabs.find((t) => t.path === s.file?.path) ?? null);
  if (!file || !tab || !PREVIEWABLE.test(file.path)) {
    return (
      <div className="preview-pane">
        <LivePreviewPanel />
        <ProofPanel />
        <SkillsPanel />
        <p className="muted preview-empty">Open an .html or .svg file to preview it here.</p>
      </div>
    );
  }
  const doc = file.path.toLowerCase().endsWith('.svg') ? `<!doctype html><body style="margin:0">${tab.draft}</body>` : tab.draft;
  return (
    <div className="preview-pane">
        <LivePreviewPanel />
        <ProofPanel />
        <SkillsPanel />
      <p className="small muted preview-note">
        Static preview of {file.path}. Scripts and network are disabled.
      </p>
      <iframe className="preview-frame" title={`Preview of ${file.path}`} sandbox="" srcDoc={doc} />
    </div>
  );
}
