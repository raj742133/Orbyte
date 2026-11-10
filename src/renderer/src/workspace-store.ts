// Workspace state for the Explorer and Editor: folder tree, the open file, Git status and the open file's diff.
// All disk and Git access goes through window.orbyte; this store only holds what main returned.
import { create } from 'zustand';
import type { OrbyteApi } from '../../shared/ipc/api';
import type { DirEntry, FileContent, GitDiff, GitStatus, WorkspaceInfo } from '../../shared/schemas/workspace';

export interface OpenFile extends FileContent {
  /** Text currently in the editor; differs from `content` while unsaved. */
  draft: string;
}

interface WorkspaceState {
  info: WorkspaceInfo;
  /** Directory path ('' = root) -> its entries, once listed. */
  dirs: Record<string, DirEntry[]>;
  expanded: Record<string, boolean>;
  file: OpenFile | null;
  git: GitStatus | null;
  diff: GitDiff | null;
  busy: boolean;
  error: string | null;
  openFolder(): Promise<void>;
  toggle(path: string): Promise<void>;
  openFile(path: string): Promise<void>;
  /** Creates a new empty file (path relative to the workspace), refreshes its folder and opens it. */
  createFile(path: string): Promise<boolean>;
  edit(draft: string): void;
  save(): Promise<boolean>;
  refreshGit(): Promise<void>;
  /** After the assistant writes a file: re-list its folders, refresh git, and open it unless another file is open. */
  revealChange(path: string): Promise<void>;
  showDiff(path: string): Promise<void>;
  closeDiff(): void;
}

const msg = (r: { message?: string }, fallback: string) => r.message || fallback;

export function createWorkspaceStore(api: OrbyteApi) {
  return create<WorkspaceState>((set, get) => {
    const list = async (path: string) => {
      const r = await api.workspace.list({ path });
      if (!r.ok) {
        set({ error: msg(r, 'The folder could not be listed.') });
        return;
      }
      set((s) => ({ dirs: { ...s.dirs, [path]: r.data.entries }, error: null }));
    };

    return {
      info: null,
      dirs: {},
      expanded: {},
      file: null,
      git: null,
      diff: null,
      busy: false,
      error: null,

      async openFolder() {
        const r = await api.workspace.open();
        if (!r.ok) return set({ error: msg(r, 'The folder could not be opened.') });
        if (!r.data) return; // picker cancelled
        set({ info: r.data, dirs: {}, expanded: {}, file: null, diff: null, error: null });
        await Promise.all([list(''), get().refreshGit()]);
      },

      async toggle(path) {
        const open = !get().expanded[path];
        set((s) => ({ expanded: { ...s.expanded, [path]: open } }));
        if (open && !get().dirs[path]) await list(path);
      },

      async openFile(path) {
        const r = await api.workspace.read({ path });
        if (!r.ok) return set({ error: msg(r, 'The file could not be opened.') });
        set({ file: { ...r.data, draft: r.data.content }, diff: null, error: null });
      },

      async createFile(path) {
        // expectedHash null means "must not exist yet", so this can never overwrite a file.
        const r = await api.workspace.write({ path, content: '', expectedHash: null });
        if (!r.ok) {
          set({ error: r.code === 'CONFLICT' ? 'A file with that name already exists.' : msg(r, 'The file could not be created.') });
          return false;
        }
        const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
        await list(parent);
        if (parent) set((s) => ({ expanded: { ...s.expanded, [parent]: true } }));
        await get().refreshGit();
        await get().openFile(path);
        return true;
      },

      edit(draft) {
        const f = get().file;
        if (f && f.draft !== draft) set({ file: { ...f, draft } });
      },

      async save() {
        const f = get().file;
        if (!f || get().busy) return false;
        set({ busy: true });
        try {
          const r = await api.workspace.write({ path: f.path, content: f.draft, expectedHash: f.hash });
          if (!r.ok) {
            set({
              error:
                r.code === 'CONFLICT'
                  ? 'The file changed on disk since it was opened. Reopen it before saving.'
                  : msg(r, 'The file could not be saved.'),
            });
            return false;
          }
          set({ file: { ...f, content: f.draft, hash: r.data.hash, size: r.data.size }, error: null });
          await get().refreshGit();
          if (get().diff?.path === f.path) await get().showDiff(f.path);
          return true;
        } finally {
          set({ busy: false });
        }
      },

      async revealChange(path) {
        if (!get().info) return;
        const parts = path.split('/');
        const dirs = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
        await Promise.all(['', ...dirs].map((d) => list(d)));
        set((s) => ({ expanded: { ...s.expanded, ...Object.fromEntries(dirs.map((d) => [d, true])) } }));
        await get().refreshGit();
        const f = get().file;
        if (!f || f.path === path) await get().openFile(path); // never replace a different file the user is editing
      },

      async refreshGit() {
        const r = await api.git.status();
        set({ git: r.ok ? r.data : null });
      },

      async showDiff(path) {
        const r = await api.git.diff({ path });
        if (!r.ok) return set({ error: msg(r, 'The diff could not be loaded.') });
        set({ diff: r.data, error: null });
      },

      closeDiff() {
        set({ diff: null });
      },
    };
  });
}

export type WorkspaceStore = ReturnType<typeof createWorkspaceStore>;
