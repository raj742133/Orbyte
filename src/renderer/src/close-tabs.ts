// Closing tabs from anywhere (tab x, Ctrl+W, menus, palette, Close others/all): tabs with unsaved edits are never
// dropped silently. One prompt covers them all: Save and close, Don't save, or Cancel.
import { choiceDialog } from './ConfirmDialog';
import type { OpenFile } from './workspace-store';

interface Closer {
  getState(): { tabs: OpenFile[]; activate(path: string): void; save(): Promise<boolean>; closeTab(path: string, force?: boolean): boolean };
}

export async function closeTabs(ws: Closer, paths: readonly string[]): Promise<void> {
  const st = ws.getState();
  const dirty = st.tabs.filter((t) => paths.includes(t.path) && t.draft !== t.content && !t.binary);
  if (dirty.length) {
    const names = dirty.length === 1 ? dirty[0]!.path.split('/').pop()! : `${dirty.length} files`;
    const choice = await choiceDialog(`${names} ${dirty.length === 1 ? 'has' : 'have'} unsaved changes. Save before closing?`, 'Save and close', "Don't save");
    if (choice === false) return;
    if (choice === true) {
      for (const t of dirty) {
        ws.getState().activate(t.path);
        if (!(await ws.getState().save())) return; // a failed save keeps everything open
      }
    }
  }
  for (const p of paths) ws.getState().closeTab(p, true);
}
