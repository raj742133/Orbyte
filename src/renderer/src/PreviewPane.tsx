// Preview view: a toolbar (dev-server state and controls), a collapsible Proof card, then the static preview of the
// open HTML/SVG file. The page is untrusted content (project rule 7), so it renders in a fully sandboxed iframe: no
// scripts, no same-origin, no forms, no navigation. The app CSP also blocks network.
import type { WorkspaceStore } from './workspace-store';
import { LivePreviewPanel } from './LivePreviewPanel';
import { LiveChromeView } from './LiveChromeView';
import { ProofPanel } from './ProofPanel';
import { MissionPanel } from './MissionPanel';

const PREVIEWABLE = /\.(html?|svg)$/i;

export function PreviewPane({ useWs }: { useWs: WorkspaceStore }) {
  const file = useWs((s) => s.file);
  const tab = useWs((s) => s.tabs.find((t) => t.path === s.file?.path) ?? null);
  const ok = !!file && !!tab && PREVIEWABLE.test(file.path);
  const doc = ok ? (file.path.toLowerCase().endsWith('.svg') ? `<!doctype html><body style="margin:0">${tab.draft}</body>` : tab.draft) : '';
  return (
    <div className="preview-pane">
      <LivePreviewPanel />
      <LiveChromeView />
      <ProofPanel />
      <MissionPanel />
      {ok ? (
        <>
          <p className="small muted preview-note">Static preview of {file.path}. Scripts and network are disabled.</p>
          <iframe className="preview-frame" title={`Preview of ${file.path}`} sandbox="" srcDoc={doc} />
        </>
      ) : (
        <p className="muted preview-empty">Open an .html or .svg file to preview it here.</p>
      )}
    </div>
  );
}
