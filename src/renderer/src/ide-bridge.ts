// Claude Code IDE bridge, renderer side: forwards the editor's open file and selected lines (active-editor.ts) to main,
// which sends selection_changed to connected `claude` sessions. Only the project id, a workspace-relative path and line
// numbers leave the renderer; main re-reads the file through the workspace policy. Debounced; nothing is sent while
// no session is connected (main answers sent: 0).
import { useEffect, useState } from 'react';
import type { OrbyteBridge } from '../../shared/ipc/api';
import type { IdeStatus } from '../../shared/schemas/ide';
import { onActiveEditorChange, type ActiveEditor } from './active-editor';

const DEBOUNCE_MS = 250;

export function startIdeSelectionSync(api: OrbyteBridge): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let connected = false;
  let latest: { projectId: string; value: ActiveEditor } | null = null;
  const flush = () => {
    timer = null;
    if (!connected || !latest) return;
    const { projectId, value } = latest;
    const lines = value.startLine !== undefined && value.endLine !== undefined ? { startLine: value.startLine, endLine: value.endLine } : {};
    void Promise.resolve(api.ide?.selection({ projectId, path: value.path, ...lines })).catch(() => undefined);
  };
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(flush, DEBOUNCE_MS);
  };
  const offChange = onActiveEditorChange((projectId, value) => {
    if (!value) return; // a closed editor sends nothing; the CLI keeps the last file
    latest = { projectId, value };
    schedule();
  });
  const onStatus = (s: IdeStatus) => {
    const was = connected;
    connected = s.clients > 0;
    if (connected && !was) schedule(); // a new session learns the current file right away
  };
  const offStatus = api.events?.on('ide:status-changed', onStatus);
  void Promise.resolve(api.ide?.status())
    .then((r) => r?.ok && onStatus(r.data))
    .catch(() => undefined);
  return () => {
    if (timer) clearTimeout(timer);
    offChange();
    offStatus?.();
  };
}

/** Bridge status for the status line and Settings. */
export function useIdeStatus(api: OrbyteBridge | null | undefined): IdeStatus | null {
  const [s, setS] = useState<IdeStatus | null>(null);
  useEffect(() => {
    if (!api?.ide) return;
    let live = true;
    void Promise.resolve(api.ide.status())
      .then((r) => live && r?.ok && setS(r.data))
      .catch(() => undefined);
    const off = api.events?.on('ide:status-changed', (v) => setS(v));
    return () => {
      live = false;
      off?.();
    };
  }, [api]);
  return s;
}
