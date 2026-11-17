// OUC-4: an optional Claude Code user-level Stop hook that drops a one-line note into the project's local INBOX
// (never injected; it only becomes a proposal on a click). Installing edits the user's own ~/.claude/settings.json,
// so it is never done silently: the caller shows the plan first and writes only after an explicit click.
// Uninstall restores the exact prior bytes (or removes the file we created) when nothing changed since; otherwise
// it removes only our entry and says so. A hook that fails must never block the CLI: the script always exits 0.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { AppError } from '../errors';

export const HOOK_MARK = 'orbyte-context-hook';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const NL = String.fromCharCode(10);

/** The script the hook runs. Appends to <cwd>/.orbyte/context/local/INBOX.md only if that folder already exists. */
export const HOOK_SCRIPT =
  [
    `// ${HOOK_MARK}: written by Orbyte. Safe to delete; uninstall from the Memory panel.`,
    "const fs = require('node:fs'); const path = require('node:path');",
    'try {',
    "  const base = path.join(process.cwd(), '.orbyte', 'context');",
    '  if (fs.existsSync(base)) {',
    "    const dir = path.join(base, 'local');",
    '    fs.mkdirSync(dir, { recursive: true });',
    "    fs.appendFileSync(path.join(dir, 'INBOX.md'), 'Claude Code finished a session outside Orbyte at ' + new Date().toISOString() + String.fromCharCode(10));",
    '  }',
    '} catch { /* never block the CLI */ }',
    'process.exit(0);',
  ].join(NL) + NL;

export type HookPlan = { ok: true; state: 'absent' | 'installed'; after: string } | { ok: false; conflict: string };

type Entry = { hooks?: Array<{ command?: string }> };

const ours = (e: Entry) => (e.hooks ?? []).some((h) => typeof h.command === 'string' && h.command.includes(HOOK_MARK));

export function planHookInstall(existing: string | null, command: string): HookPlan {
  let cfg: Record<string, unknown> = {};
  if (existing !== null && existing.trim() !== '') {
    try {
      const v: unknown = JSON.parse(existing);
      if (typeof v !== 'object' || v === null || Array.isArray(v)) return { ok: false, conflict: 'settings.json is not a JSON object. Nothing was changed.' };
      cfg = v as Record<string, unknown>;
    } catch {
      return { ok: false, conflict: 'settings.json is not valid JSON. Fix it by hand; nothing was changed.' };
    }
  }
  const hooksRaw = cfg['hooks'];
  if (hooksRaw !== undefined && (typeof hooksRaw !== 'object' || hooksRaw === null || Array.isArray(hooksRaw))) return { ok: false, conflict: '"hooks" in settings.json has an unexpected shape. Nothing was changed.' };
  const hooks = { ...((hooksRaw as Record<string, unknown> | undefined) ?? {}) };
  const stopRaw = hooks['Stop'];
  if (stopRaw !== undefined && !Array.isArray(stopRaw)) return { ok: false, conflict: '"hooks.Stop" has an unexpected shape. Nothing was changed.' };
  const stop = [...((stopRaw as Entry[] | undefined) ?? [])];
  if (stop.some(ours)) return { ok: true, state: 'installed', after: existing ?? '' };
  stop.push({ hooks: [{ type: 'command', command } as { command: string }] });
  hooks['Stop'] = stop;
  return { ok: true, state: 'absent', after: JSON.stringify({ ...cfg, hooks }, null, 2) + NL };
}

/** Removes only our Stop entry; used when the file changed after we wrote it. */
export function stripOurHook(existing: string): string | null {
  try {
    const cfg = JSON.parse(existing) as { hooks?: { Stop?: Entry[] } };
    const stop = cfg.hooks?.Stop;
    if (!Array.isArray(stop) || !stop.some(ours)) return null;
    const rest = stop.filter((e) => !ours(e));
    if (rest.length) cfg.hooks!.Stop = rest;
    else {
      delete cfg.hooks!.Stop;
      if (Object.keys(cfg.hooks!).length === 0) delete cfg.hooks;
    }
    return JSON.stringify(cfg, null, 2) + NL;
  } catch {
    return null;
  }
}

interface Backup {
  original: string | null;
  wroteSha: string;
}

export interface HookStatus {
  settingsPath: string;
  installed: boolean;
  /** What installing would write, for review. Null when already installed or when there is a conflict. */
  after: string | null;
  /** Hash of the current settings text (null when the file does not exist); echoed back on install. */
  beforeSha: string | null;
  conflict: string | null;
}

export function createHookManager(deps: { settingsPath: string; dataDir: string }) {
  const scriptPath = join(deps.dataDir, `${HOOK_MARK}.cjs`);
  const backupPath = join(deps.dataDir, `${HOOK_MARK}.backup.json`);
  const command = `node "${scriptPath}"`;
  const read = (p: string) => readFile(p, 'utf8').catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? null : Promise.reject(e)));

  async function status(): Promise<HookStatus> {
    const before = await read(deps.settingsPath);
    const beforeSha = before === null ? null : sha(before);
    const plan = planHookInstall(before, command);
    if (!plan.ok) return { settingsPath: deps.settingsPath, installed: false, after: null, beforeSha, conflict: plan.conflict };
    return { settingsPath: deps.settingsPath, installed: plan.state === 'installed', after: plan.state === 'installed' ? null : plan.after, beforeSha, conflict: null };
  }

  return {
    status,
    /** `beforeSha` is the hash of the settings text the user reviewed; a change since then refuses the write. */
    async install(beforeSha: string | null): Promise<HookStatus> {
      const before = await read(deps.settingsPath);
      if ((before === null ? null : sha(before)) !== beforeSha) throw new AppError('CONFLICT', 'settings.json changed since you reviewed it. Review again.');
      const plan = planHookInstall(before, command);
      if (!plan.ok) throw new AppError('CONFLICT', plan.conflict);
      if (plan.state === 'absent') {
        await mkdir(deps.dataDir, { recursive: true });
        await writeFile(scriptPath, HOOK_SCRIPT, 'utf8');
        const bk: Backup = { original: before, wroteSha: sha(plan.after) };
        await writeFile(backupPath, JSON.stringify(bk), 'utf8');
        await mkdir(dirname(deps.settingsPath), { recursive: true });
        await writeFile(deps.settingsPath, plan.after, 'utf8');
      }
      return status();
    },
    async uninstall(): Promise<{ restored: 'exact' | 'entry-only' | 'nothing' }> {
      const cur = await read(deps.settingsPath);
      const bkText = await read(backupPath);
      let result: 'exact' | 'entry-only' | 'nothing' = 'nothing';
      if (cur !== null) {
        const bk = bkText ? (JSON.parse(bkText) as Backup) : null;
        if (bk && sha(cur) === bk.wroteSha) {
          if (bk.original === null) await rm(deps.settingsPath, { force: true });
          else await writeFile(deps.settingsPath, bk.original, 'utf8');
          result = 'exact';
        } else {
          const stripped = stripOurHook(cur);
          if (stripped !== null) {
            await writeFile(deps.settingsPath, stripped, 'utf8');
            result = 'entry-only';
          }
        }
      }
      await rm(backupPath, { force: true });
      await rm(scriptPath, { force: true });
      return { restored: result };
    },
  };
}
export type HookManager = ReturnType<typeof createHookManager>;
