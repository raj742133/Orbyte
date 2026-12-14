// Workspace state for the Explorer and Editor: folder tree, the open file, Git status and the open file's diff.
// All disk and Git access goes through window.orbyte; this store only holds what main returned.
import { create } from 'zustand';
import { viewerKind } from './office-parse';
import { parseHunks, revertHunk } from './hunks';
import type { OrbyteApi } from '../../shared/ipc/api';
import type { GithubPublishCheck } from '../../shared/schemas/github';
import { allLines, changedLines, hasChanges, unifiedChanges, type LineChanges } from './line-diff';
import type { DirEntry, FileContent, GitBranch, GitDiff, GitInfo, GitStatus, WorkspaceInfo } from '../../shared/schemas/workspace';

export interface OpenFile extends FileContent {
  /** Text currently in the editor; differs from `content` while unsaved. */
  draft: string;
  /** A binary file shown in a viewer (image, Office file). It has no text and can never be saved. */
  binary?: boolean;
}

interface WorkspaceState {
  info: WorkspaceInfo;
  /** Directory path ('' = root) -> its entries, once listed. */
  dirs: Record<string, DirEntry[]>;
  expanded: Record<string, boolean>;
  /** Every open tab, in order. `file` is the active one (null when none are open). */
  tabs: OpenFile[];
  file: OpenFile | null;
  /** 1-based caret position of the active editor, for the status bar. */
  cursor: { line: number; col: number } | null;
  setCursor(line: number, col: number): void;
  /** One-shot request for the editor to move the caret (search results). `n` makes repeats distinct. */
  reveal: { path: string; line: number; n: number } | null;
  /** Opens a file and, when a line is given, puts the caret there. */
  openAt(path: string, line?: number): Promise<void>;
  git: GitStatus | null;
  /** Branch, upstream, ahead/behind and remotes (G1). Refreshed with git status; no polling. */
  gitInfo: GitInfo | null;
  branches: GitBranch[];
  /** Name of the running sync-type operation, or null. */
  gitBusy: 'sync' | 'fetch' | 'pull' | 'push' | 'branch' | null;
  /** Last result line from a sync-type operation (success summary or error text). */
  gitNote: string;
  diff: GitDiff | null;
  /** Whether the shown diff is the staged one (index vs HEAD); only working-tree diffs offer per-change undo. */
  diffStaged: boolean;
  busy: boolean;
  error: string | null;
  /** Open tabs with unsaved edits whose file changed on disk meanwhile; the editor offers Reload or Keep mine. */
  diskChanged: string[];
  /** Recently closed tabs, newest last (Reopen Closed Editor, Ctrl+Shift+T). */
  closed: string[];
  reopenClosed(): Promise<boolean>;
  /** Drops the unsaved edits of `path` and shows the file as it is on disk. */
  reloadFromDisk(path: string): Promise<void>;
  /** Keeps the unsaved edits of `path`; the next save replaces the file on disk. */
  keepMine(path: string): Promise<void>;
  openFolder(): Promise<void>;
  /** Picks up a folder main already has open for this project (restored at startup) and reopens its saved tabs. */
  adoptCurrent(): Promise<void>;
  /** The main process closed this project's folder (the first project was removed): forget everything about it. */
  folderClosed(): void;
  toggle(path: string): Promise<void>;
  openFile(path: string): Promise<void>;
  /** Creates a new empty file (path relative to the workspace), refreshes its folder and opens it. */
  createFile(path: string): Promise<boolean>;
  /** Creates one folder (path relative to the workspace) and shows it. */
  createFolder(path: string): Promise<boolean>;
  /** Renames or moves a file or folder; open tabs under it follow the new path. */
  renameEntry(from: string, to: string): Promise<boolean>;
  /** Moves a file or folder to the OS trash and closes any tabs under it. */
  deleteEntry(path: string): Promise<boolean>;
  edit(draft: string): void;
  /** Makes an already open tab the active one. */
  activate(path: string): void;
  /** Closes a tab. A tab with unsaved edits is only closed when `force` is set (the UI asks first). */
  closeTab(path: string, force?: boolean): boolean;
  save(): Promise<boolean>;
  /** Saves every tab with unsaved edits, one after another. Resolves to false if any save failed. */
  saveAll(): Promise<boolean>;
  refreshGit(): Promise<void>;
  /** The disk changed under us: re-list every loaded folder (dropping ones that vanished) and refresh git. */
  syncFromDisk(): Promise<void>;
  /** After the assistant writes a file: re-list its folders, refresh git, and open it unless another file is open. */
  revealChange(path: string): Promise<void>;
  /** True while the assistant is working on this project: file changes on disk are then followed in the editor. */
  agentRun: boolean;
  /** Paths seen changing while the assistant ran, since the app started (the Changes view's "This session" filter). */
  sessionPaths: string[];
  setAgentRun(running: boolean): void;
  /** The last change an agent (or anything outside the editor) made to an open file, for the live highlight. */
  /** `sticky`: an agent's edit; its marks stay until the user edits the file or dismisses them (others fade). */
  live: { path: string; changes: LineChanges; n: number; sticky?: boolean } | null;
  /** Opens the file the assistant just changed, brings it forward and marks the lines that changed. */
  followChange(path: string): Promise<void>;
  /** Removes the changed-lines marks (the user dismissed them or edited the file). */
  dismissLive(): void;
  /** An edit approved outside the agent runtime (Claude Code in the terminal, IDE bridge) will land on disk soon:
   *  follow it like an agent edit when the file next changes (within a minute). */
  expectChange(path: string): Promise<void>;
  showDiff(path: string, staged?: boolean): Promise<void>;
  /** Puts one change (hunk) of the shown working-tree diff back to how it was. Resolves to null or the error text. */
  revertHunk(index: number): Promise<string | null>;
  stage(paths: string[]): Promise<void>;
  unstage(paths: string[]): Promise<void>;
  /** Commits what is staged. Resolves to null on success or the error text. */
  commit(message: string): Promise<string | null>;
  /** Switch to / create a branch. Resolve to null or the error text. */
  checkoutBranch(name: string): Promise<string | null>;
  createBranch(name: string): Promise<string | null>;
  loadBranches(): Promise<void>;
  /** Fetch, then fast-forward pull when behind, then push when ahead. Stops on divergence. */
  sync(): Promise<void>;
  fetchRemote(): Promise<void>;
  /** Push the current branch (sets the upstream on first push). */
  pushBranch(): Promise<void>;
  /** G3: preflight data for the publish dialog (null on error, with gitNote set). */
  publishCheck(): Promise<GithubPublishCheck | null>;
  /** G3: create the repo on GitHub and push. Resolves to an error message, or null on success or cancel. */
  publishToGithub(a: { name: string; private: boolean; description?: string }): Promise<string | null>;
  /** Asks main to confirm natively, then discards. Resolves to the number discarded (0 if cancelled). */
  discard(paths: string[]): Promise<number>;
  amend(message?: string): Promise<string | null>;
  undoCommit(): Promise<string | null>;
  closeDiff(): void;
}

/** Keeps `file` (the active tab) in step with `tabs`. */
// Open tabs per folder, so a restart reopens them (Drift parity). Paths are project-relative; main still vets each read.
export const TABS_KEY = (root: string) => `orbyte:tabs:${root.toLowerCase()}`;
export function loadTabs(root: string): { paths: string[]; active: string | null } {
  try {
    const v = JSON.parse(localStorage.getItem(TABS_KEY(root)) ?? 'null') as { paths?: unknown; active?: unknown } | null;
    const paths = Array.isArray(v?.paths) ? v.paths.filter((p): p is string => typeof p === 'string').slice(0, 20) : [];
    return { paths, active: typeof v?.active === 'string' ? v.active : null };
  } catch {
    return { paths: [], active: null };
  }
}
export function saveTabs(root: string, paths: string[], active: string | null): void {
  try {
    localStorage.setItem(TABS_KEY(root), JSON.stringify({ paths: paths.slice(0, 20), active }));
  } catch {
    /* a convenience */
  }
}
const withTabs = (tabs: OpenFile[], activePath: string | null) => ({
  tabs,
  file: tabs.find((t) => t.path === activePath) ?? null,
});
const isDirty = (f: OpenFile) => f.draft !== f.content;

const parentOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const under = (p: string, root: string) => p === root || p.startsWith(`${root}/`);
const NAME_ERRORS: Record<string, string> = {
  CONFLICT: 'An item with that name already exists.',
  NOT_FOUND: 'That location no longer exists.',
};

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
    /** expectChange: path -> the file's hash when the edit was approved (null = it did not exist) and when. */
    const expected = new Map<string, { hash: string | null; at: number }>();
    const EXPECT_MS = 60_000;

    return {
      info: null,
      dirs: {},
      expanded: {},
      tabs: [],
      file: null,
      cursor: null,
      reveal: null,
      agentRun: false,
      sessionPaths: [],
      diffStaged: false,
      live: null,
      git: null,
      gitInfo: null,
      branches: [],
      gitBusy: null,
      gitNote: '',
      diff: null,
      busy: false,
      error: null,
      diskChanged: [],
      closed: [],

      async reloadFromDisk(path) {
        const r = await api.workspace.read({ path });
        if (!r.ok) return set({ error: msg(r, 'The file could not be read.') });
        const next: OpenFile = { ...r.data, draft: r.data.content };
        set((s) => ({ ...withTabs(s.tabs.map((t) => (t.path === path ? next : t)), s.file?.path ?? null), diskChanged: s.diskChanged.filter((p) => p !== path), error: null }));
      },

      async keepMine(path) {
        const r = await api.workspace.read({ path });
        // The disk version becomes the base, so the unsaved edits stay and the next save is no longer a conflict.
        const base = r.ok ? { hash: r.data.hash, content: r.data.content } : null;
        set((s) => {
          const tabs = s.tabs.map((t) => (t.path === path && base ? { ...t, ...base } : t));
          return { ...withTabs(tabs, s.file?.path ?? null), diskChanged: s.diskChanged.filter((p) => p !== path), error: null };
        });
      },

      async openFolder() {
        const r = await api.workspace.open();
        if (!r.ok) return set({ error: msg(r, 'The folder could not be opened.') });
        if (!r.data) return; // picker cancelled
        set({ info: r.data, dirs: {}, expanded: {}, ...withTabs([], null), diff: null, error: null });
        await Promise.all([list(''), get().refreshGit()]);
      },

      async adoptCurrent() {
        if (get().info) return;
        const r = await api.workspace.current();
        if (!r.ok || !r.data || get().info) return;
        const saved = loadTabs(r.data.root); // read before the set below, which saves the (still empty) tab list
        set({ info: r.data, dirs: {}, expanded: {}, ...withTabs([], null), diff: null, error: null });
        await Promise.all([list(''), get().refreshGit()]);
        for (const p of saved.paths) await get().openFile(p).catch(() => undefined);
        if (saved.active && get().tabs.some((t) => t.path === saved.active)) await get().openFile(saved.active);
      },

      folderClosed() {
        set({ info: null, dirs: {}, expanded: {}, ...withTabs([], null), git: null, gitInfo: null, branches: [], diff: null, error: null });
      },

      async toggle(path) {
        const open = !get().expanded[path];
        set((s) => ({ expanded: { ...s.expanded, [path]: open } }));
        if (open && !get().dirs[path]) await list(path);
      },

      async openFile(path) {
        const r = await api.workspace.read({ path });
        const { tabs, file } = get();
        const existing = tabs.find((t) => t.path === path);
        if (!r.ok && r.code === 'BINARY' && viewerKind(path)) {
          // Images and Office files open as a read-only viewer tab; the viewer fetches the bytes itself.
          const tab: OpenFile = { path, content: '', draft: '', encoding: 'utf8', eol: 'lf', hash: '', size: 0, binary: true };
          const list3 = existing ? tabs.map((t) => (t.path === path ? tab : t)) : [...tabs, tab];
          return set({ ...withTabs(list3, path), diff: null, error: null });
        }
        if (!r.ok) return set({ error: msg(r, 'The file could not be opened.') });
        // A tab with unsaved edits keeps them: switching files must never discard work.
        const next: OpenFile = existing && isDirty(existing) ? existing : { ...r.data, draft: r.data.content };
        const list2 = existing ? tabs.map((t) => (t.path === path ? next : t)) : [...tabs, next];
        set({ ...withTabs(list2, path), diff: file?.path === path ? get().diff : null, error: null });
      },

      async openAt(path, line) {
        await get().openFile(path);
        if (line && get().file?.path === path) set({ reveal: { path, line, n: Date.now() } });
      },

      setCursor(line, col) {
        const c = get().cursor;
        if (!c || c.line !== line || c.col !== col) set({ cursor: { line, col } });
      },

      activate(path) {
        if (get().file?.path === path || !get().tabs.some((t) => t.path === path)) return;
        set({ ...withTabs(get().tabs, path), diff: null });
      },

      closeTab(path, force = false) {
        const { tabs, file } = get();
        const i = tabs.findIndex((t) => t.path === path);
        if (i < 0) return false;
        if (isDirty(tabs[i]!) && !force) return false;
        const rest = tabs.filter((t) => t.path !== path);
        const nextActive = file?.path === path ? (rest[i] ?? rest[i - 1])?.path ?? null : (file?.path ?? null);
        set({ ...withTabs(rest, nextActive), diff: file?.path === path ? null : get().diff, closed: [...get().closed.filter((p) => p !== path), path].slice(-20), diskChanged: get().diskChanged.filter((p) => p !== path) });
        return true;
      },

      async reopenClosed() {
        const closed = [...get().closed];
        while (closed.length) {
          const p = closed.pop()!;
          set({ closed });
          if (get().tabs.some((t) => t.path === p)) continue;
          await get().openFile(p);
          if (get().file?.path === p) return true;
        }
        return false;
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

      async createFolder(path) {
        const r = await api.workspace.mkdir({ path });
        if (!r.ok) {
          set({ error: NAME_ERRORS[r.code] ?? msg(r, 'The folder could not be created.') });
          return false;
        }
        const parent = parentOf(path);
        await list(parent);
        set((s) => ({ expanded: { ...s.expanded, ...(parent ? { [parent]: true } : {}) }, error: null }));
        return true;
      },

      async renameEntry(from, to) {
        const r = await api.workspace.rename({ from, to });
        if (!r.ok) {
          set({ error: NAME_ERRORS[r.code] ?? msg(r, 'The item could not be renamed.') });
          return false;
        }
        const move = (p: string) => (under(p, from) ? to + p.slice(from.length) : p);
        const { tabs, file, expanded } = get();
        const nextTabs = tabs.map((t) => (under(t.path, from) ? { ...t, path: move(t.path) } : t));
        const reopen = Object.keys(expanded).filter((k) => expanded[k] && under(k, from)).map(move);
        set((s) => ({
          ...withTabs(nextTabs, file ? move(file.path) : null),
          dirs: Object.fromEntries(Object.entries(s.dirs).filter(([k]) => !under(k, from))),
          expanded: Object.fromEntries(Object.entries(s.expanded).map(([k, v]) => [move(k), v])),
          diff: null,
          error: null,
        }));
        await Promise.all([...new Set([parentOf(from), parentOf(to), ...reopen])].map((d) => list(d)));
        await get().refreshGit();
        return true;
      },

      async deleteEntry(path) {
        const r = await api.workspace.delete({ path });
        if (!r.ok) {
          set({ error: msg(r, 'The item could not be deleted.') });
          return false;
        }
        for (const t of get().tabs.filter((x) => under(x.path, path))) get().closeTab(t.path, true);
        set((s) => ({
          dirs: Object.fromEntries(Object.entries(s.dirs).filter(([k]) => !under(k, path))),
          expanded: Object.fromEntries(Object.entries(s.expanded).filter(([k]) => !under(k, path))),
          error: null,
        }));
        await list(parentOf(path));
        await get().refreshGit();
        return true;
      },

      edit(draft) {
        const f = get().file;
        if (!f || f.draft === draft) return;
        const next = { ...f, draft };
        set({ tabs: get().tabs.map((t) => (t.path === f.path ? next : t)), file: next });
      },

      async save() {
        const f = get().file;
        if (!f || get().busy || f.binary) return false;
        set({ busy: true });
        try {
          const r = await api.workspace.write({ path: f.path, content: f.draft, expectedHash: f.hash });
          if (!r.ok) {
            if (r.code === 'CONFLICT') set((s) => ({ diskChanged: s.diskChanged.includes(f.path) ? s.diskChanged : [...s.diskChanged, f.path], error: null }));
            else set({ error: msg(r, 'The file could not be saved.') });
            return false;
          }
          const saved = { ...f, content: f.draft, hash: r.data.hash, size: r.data.size };
          const cur = get().tabs.find((t) => t.path === f.path);
          // Keep anything typed while the write was in flight.
          const merged = cur && cur.draft !== f.draft ? { ...saved, draft: cur.draft } : saved;
          set({ tabs: get().tabs.map((t) => (t.path === f.path ? merged : t)), file: get().file?.path === f.path ? merged : get().file, error: null });
          await get().refreshGit();
          if (get().diff?.path === f.path) await get().showDiff(f.path);
          return true;
        } finally {
          set({ busy: false });
        }
      },

      async saveAll() {
        const before = get().file?.path ?? null;
        let ok = true;
        for (const t of get().tabs.filter((x) => x.draft !== x.content)) {
          get().activate(t.path);
          if (!(await get().save())) ok = false;
        }
        if (before && get().tabs.some((t) => t.path === before)) get().activate(before);
        return ok;
      },

      async revealChange(path) {
        if (!get().info) return;
        const parts = path.split('/');
        const dirs = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
        await Promise.all(['', ...dirs].map((d) => list(d)));
        set((s) => ({ expanded: { ...s.expanded, ...Object.fromEntries(dirs.map((d) => [d, true])) } }));
        await get().refreshGit();
        const f = get().file;
        const open = get().tabs.some((t) => t.path === path);
        // Open a new file only when nothing is open; refresh a file that is already a tab (unsaved edits are kept).
        if (!f || open) {
          const active = get().file?.path;
          await get().openFile(path);
          if (f && active && active !== path) get().activate(active);
        }
      },

      async syncFromDisk() {
        if (!get().info) return;
        const before = new Set((get().git?.files ?? []).map((f) => f.path));
        const paths = Object.keys(get().dirs);
        const results = await Promise.all(paths.map(async (p) => [p, await api.workspace.list({ path: p })] as const));
        set((s) => {
          const dirs = { ...s.dirs };
          for (const [p, r] of results) {
            if (r.ok) dirs[p] = r.data.entries;
            else if (p !== '') delete dirs[p];
          }
          return { dirs };
        });
        await get().refreshGit();
        // Reload open tabs that are clean and whose file changed on disk; unsaved edits are never replaced.
        for (const t of get().tabs.filter((x) => !isDirty(x))) {
          const r = await api.workspace.read({ path: t.path });
          const cur = get().tabs.find((x) => x.path === t.path);
          if (!r.ok || !cur || isDirty(cur) || r.data.hash === cur.hash) continue;
          const next: OpenFile = { ...r.data, draft: r.data.content };
          const changes = changedLines(cur.content, r.data.content);
          const follow = (get().agentRun || expected.delete(t.path)) && hasChanges(changes);
          if (follow && !get().sessionPaths.includes(t.path)) set((s) => ({ sessionPaths: [...s.sessionPaths, t.path].slice(-500) }));
          set((s) => ({
            ...withTabs(s.tabs.map((x) => (x.path === t.path ? next : x)), follow ? t.path : (s.file?.path ?? null)),
            ...(hasChanges(changes) ? { live: { path: t.path, changes, n: Date.now(), sticky: follow } } : {}),
          }));
        }
        // Unsaved tabs whose file changed on disk are flagged, never replaced: the editor asks what to keep.
        for (const t of get().tabs.filter((x) => isDirty(x) && !x.binary)) {
          const r = await api.workspace.read({ path: t.path });
          const cur = get().tabs.find((x) => x.path === t.path);
          if (!r.ok || !cur || r.data.hash === cur.hash || get().diskChanged.includes(t.path)) continue;
          set((s) => ({ diskChanged: [...s.diskChanged, t.path] }));
        }
        // Edits approved in the IDE bridge review: Claude Code writes them itself, so they show up here as a disk change.
        for (const [p, e] of [...expected]) {
          if (Date.now() - e.at > EXPECT_MS) {
            expected.delete(p);
            continue;
          }
          const r = await api.workspace.read({ path: p });
          if (!r.ok || r.data.hash === e.hash) continue;
          expected.delete(p);
          await get().followChange(p);
        }
        // While the assistant works, a file that newly shows up as changed is opened so the edit can be watched.
        if (get().agentRun) {
          const appeared = (get().git?.files ?? []).filter((f) => !before.has(f.path)).map((f) => f.path).filter((p) => !get().sessionPaths.includes(p));
          if (appeared.length) set((s) => ({ sessionPaths: [...s.sessionPaths, ...appeared].slice(-500) }));
          const fresh = (get().git?.files ?? []).filter((f) => !before.has(f.path) && f.worktree !== 'D' && f.index !== 'D' && !get().tabs.some((t) => t.path === f.path));
          for (const f of fresh.slice(0, 2)) await get().followChange(f.path);
        }
      },

      setAgentRun(running) {
        if (get().agentRun !== running) set({ agentRun: running });
      },

      async followChange(path) {
        if (!get().info) return;
        const prev = get().tabs.find((t) => t.path === path);
        const prevText = prev && !isDirty(prev) ? prev.content : null;
        const r = await api.workspace.read({ path });
        if (!r.ok) return;
        let changes: LineChanges;
        if (prevText !== null) changes = changedLines(prevText, r.data.content);
        else {
          const d = await api.git.diff({ path });
          changes = d.ok && d.data.diff ? unifiedChanges(d.data.diff) : allLines(r.data.content);
        }
        await get().revealChange(path); // refresh the Explorer and Git
        await get().openFile(path);
        get().activate(path);
        const keep = get().live;
        if (hasChanges(changes) || !keep || keep.path !== path) set({ live: { path, changes, n: Date.now(), sticky: true } });
      },

      dismissLive() {
        if (get().live) set({ live: null });
      },

      async expectChange(path) {
        if (!get().info) return;
        const r = await api.workspace.read({ path });
        expected.set(path, { hash: r.ok ? r.data.hash : null, at: Date.now() });
      },

      async refreshGit() {
        const [r, i] = await Promise.all([api.git.status(), api.git.info()]);
        set({ git: r.ok ? r.data : null, gitInfo: i.ok ? i.data : null });
      },

      async loadBranches() {
        const r = await api.git.branches();
        set({ branches: r.ok ? r.data.branches : [] });
      },

      async checkoutBranch(name) {
        set({ gitBusy: 'branch' });
        const r = await api.git.checkout({ name });
        set({ gitBusy: null });
        await get().refreshGit();
        await get().syncFromDisk();
        return r.ok ? null : msg(r, 'Could not switch branch.');
      },

      async createBranch(name) {
        set({ gitBusy: 'branch' });
        const r = await api.git.createBranch({ name });
        set({ gitBusy: null });
        await get().refreshGit();
        return r.ok ? null : msg(r, 'Could not create the branch.');
      },

      async fetchRemote() {
        set({ gitBusy: 'fetch', gitNote: '' });
        const r = await api.git.fetch();
        set({ gitBusy: null, gitNote: r.ok ? 'Fetched.' : msg(r, 'Fetch failed.') });
        await get().refreshGit();
      },

      async publishCheck() {
        const r = await api.github.publishCheck();
        if (!r.ok) {
          set({ gitNote: msg(r, 'Could not check this folder for publishing.') });
          return null;
        }
        return r.data;
      },

      async publishToGithub(a) {
        set({ gitBusy: 'push', gitNote: '' });
        const r = await api.github.publish(a);
        set({ gitBusy: null, gitNote: r.ok ? (r.data.cancelled ? 'Publish cancelled.' : `Published: ${r.data.url}`) : msg(r, 'Publish failed.') });
        await get().refreshGit();
        return r.ok ? null : msg(r, 'Publish failed.');
      },

      async pushBranch() {
        set({ gitBusy: 'push', gitNote: '' });
        const r = await api.git.push();
        set({ gitBusy: null, gitNote: r.ok ? 'Pushed.' : msg(r, 'Push failed.') });
        await get().refreshGit();
      },

      async sync() {
        set({ gitBusy: 'sync', gitNote: '' });
        const fail = async (r: { ok: false } & Parameters<typeof msg>[0], fallback: string) => {
          set({ gitBusy: null, gitNote: msg(r, fallback) });
          await get().refreshGit();
        };
        const f = await api.git.fetch();
        if (!f.ok) return fail(f, 'Fetch failed.');
        await get().refreshGit();
        const info = get().gitInfo;
        if (info && info.behind > 0) {
          const p = await api.git.pull();
          if (!p.ok) return fail(p, 'Pull failed. The branch has diverged; merge or rebase outside Orbyte for now.');
          await get().syncFromDisk();
        }
        const after = get().gitInfo;
        if (after && (after.ahead > 0 || !after.upstream)) {
          const p = await api.git.push();
          if (!p.ok) return fail(p, 'Push failed.');
        }
        set({ gitBusy: null, gitNote: 'Up to date.' });
        await get().refreshGit();
      },

      async discard(paths) {
        const r = await api.git.discard({ paths });
        await get().refreshGit();
        await get().syncFromDisk();
        if (!r.ok) {
          set({ error: msg(r, 'Discard failed.') });
          return 0;
        }
        return r.data.discarded;
      },

      async amend(message) {
        const r = await api.git.amend(message ? { message } : {});
        await get().refreshGit();
        return r.ok ? null : msg(r, 'Amend failed.');
      },

      async undoCommit() {
        const r = await api.git.undoCommit();
        await get().refreshGit();
        return r.ok ? null : msg(r, 'Nothing to undo.');
      },

      async stage(paths) {
        const r = await api.git.stage({ paths });
        if (!r.ok) set({ error: msg(r, 'The files could not be staged.') });
        await get().refreshGit();
      },

      async unstage(paths) {
        const r = await api.git.unstage({ paths });
        if (!r.ok) set({ error: msg(r, 'The files could not be unstaged.') });
        await get().refreshGit();
      },

      async commit(message) {
        const r = await api.git.commit({ message });
        await get().refreshGit();
        if (!r.ok) return msg(r, 'The commit failed.');
        set({ diff: null, error: null });
        return null;
      },

      async showDiff(path, staged = false) {
        const r = await api.git.diff(staged ? { path, staged } : { path });
        if (!r.ok) return set({ error: msg(r, 'The diff could not be loaded.') });
        set({ diff: r.data, diffStaged: staged, error: null });
      },

      async revertHunk(index) {
        const d = get().diff;
        if (!d || get().diffStaged) return 'Only unstaged changes can be undone one at a time.';
        const open = get().tabs.find((t) => t.path === d.path);
        if (open && isDirty(open)) return 'Save or discard your edits to this file first.';
        const h = parseHunks(d.diff).hunks[index];
        if (!h) return 'That change is no longer in the diff.';
        const r = await api.workspace.read({ path: d.path });
        if (!r.ok) return msg(r, 'The file could not be read.');
        const next = revertHunk(r.data.content, h);
        if (next === null) return 'The file changed since the diff was shown. Refresh the diff and try again.';
        const w = await api.workspace.write({ path: d.path, content: next, expectedHash: r.data.hash });
        if (!w.ok) return msg(w, 'The change could not be undone.');
        await get().syncFromDisk();
        await get().showDiff(d.path);
        return null;
      },

      closeDiff() {
        set({ diff: null });
      },
    };
  });
}

export type WorkspaceStore = ReturnType<typeof createWorkspaceStore>;
