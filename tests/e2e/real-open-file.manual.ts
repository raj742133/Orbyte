// Manual (real CLIs, a throwaway project): ask "where is the code that renders the project tabs?" once on Claude Code
// and once on Antigravity, and record whether main emitted editor:highlight with a real path and lines (Claude Code via
// the open_file / highlight_code MCP tool, Antigravity via the `[[open:path#Lx-y]]` marker), plus the chat reply.
// Run after `npm run build`: npx tsx tests/e2e/real-open-file.manual.ts [claude,agy] (default: both)
// Larger repo: ORBYTE_REAL_SRC_DIR=<folder> copies that folder (e.g. this repo's src/) into the throwaway project as src/
// instead of the tiny fixture, and ORBYTE_REAL_EXPECT=<path> names the file the highlight must point at. The original
// folder is only read. ORBYTE_REAL_MODEL picks the Claude model (default haiku).
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, type Page } from '@playwright/test';
import { cleanupTempDirs, makeTempDir } from '../fixtures/temp-dirs';

const parts = new Set((process.argv[2] ?? 'claude,agy').split(','));
const model = process.env['ORBYTE_REAL_MODEL'] ?? 'haiku';
const base = makeTempDir(join(tmpdir(), 'orbyte-ropen-'));
const ws = join(base, 'fixture');
const t0 = Date.now();
const log = (...a: unknown[]) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
const call = <T = any>(page: Page, path: string, arg?: unknown): Promise<T> =>
  page.evaluate(([c, a]) => (c as string).split('.').reduce((o: any, k) => o[k], (window as any).orbyte)(a), [path, arg] as const) as Promise<T>;

const TABS = `import { useState } from 'react';
import { useProjects } from './store';

export function ProjectTabs() {
  const { projects, activeId, select } = useProjects();
  const [hover, setHover] = useState<string | null>(null);
  return (
    <div className="project-tabs" role="tablist">
      {projects.map((p) => (
        <button
          key={p.id}
          role="tab"
          aria-selected={p.id === activeId}
          className={hover === p.id ? 'tab hover' : 'tab'}
          onMouseEnter={() => setHover(p.id)}
          onClick={() => select(p.id)}
        >
          {p.name}
        </button>
      ))}
    </div>
  );
}
`;

(async () => {
  mkdirSync(join(ws, 'src'), { recursive: true });
  const srcDir = process.env['ORBYTE_REAL_SRC_DIR'];
  if (srcDir) {
    cpSync(srcDir, join(ws, 'src'), { recursive: true });
    writeFileSync(join(ws, 'README.md'), '# Copy of an Electron + React app\n');
  } else {
    writeFileSync(join(ws, 'README.md'), '# Fixture app\nA tiny React shell.\n');
    writeFileSync(join(ws, 'src', 'ProjectTabs.tsx'), TABS);
    writeFileSync(join(ws, 'src', 'store.ts'), "export function useProjects() {\n  return { projects: [] as Array<{ id: string; name: string }>, activeId: '', select: (_id: string) => {} };\n}\n");
    writeFileSync(join(ws, 'src', 'App.tsx'), "import { ProjectTabs } from './ProjectTabs';\n\nexport function App() {\n  return (\n    <main>\n      <ProjectTabs />\n    </main>\n  );\n}\n");
  }
  const expectPath = process.env['ORBYTE_REAL_EXPECT'] ?? 'src/ProjectTabs.tsx';
  const g = (...a: string[]) => execFileSync('git', a, { cwd: ws, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  g('add', '.');
  g('commit', '-q', '-m', 'init');
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  const app = await electron.launch({ args: ['.'], env });
  const page = await app.firstWindow();
  const open = async () => {
    await page.waitForSelector('.workbench');
    await page.waitForTimeout(1500);
    if (await page.locator('.explorer-root').count()) return;
    await page.getByRole('button', { name: 'Open folder' }).click();
    await page.waitForSelector('.explorer-root');
  };
  await open();
  if (parts.has('claude')) log('add cc:', JSON.stringify(await call(page, 'providers.add', { label: 'Claude Code', kind: 'claude-code', target: JSON.stringify({ command: 'claude', loginTermsAcknowledged: true, model }) })).slice(0, 120));
  if (parts.has('agy')) log('add agy:', JSON.stringify(await call(page, 'providers.add', { label: 'Antigravity CLI', kind: 'agent-cli', target: JSON.stringify({ command: 'agy', mode: 'login', loginTermsAcknowledged: true }) })).slice(0, 120));
  await page.reload();
  await open();
  await call(page, 'settings.update', { autoDraft: false });
  const provs: any = await call(page, 'providers.list');
  const install = () =>
    page.evaluate(() => {
      (window as any).__hl = [];
      (window as any).__steps = [];
      (window as any).orbyte.events.on('editor:highlight', (e: unknown) => (window as any).__hl.push(e));
      (window as any).orbyte.events.on('tasks:progress', (e: any) => {
        if (e && !e.partial && typeof e.text === 'string') (window as any).__steps.push(e.text.slice(0, 160));
      });
    });
  const prompt = 'where is the code that renders the project tabs?';
  for (const kind of ['claude-code', 'agent-cli'] as const) {
    if ((kind === 'claude-code' && !parts.has('claude')) || (kind === 'agent-cli' && !parts.has('agy'))) continue;
    const pid = provs.data.find((p: any) => p.kind === kind)?.id;
    await install();
    let r: any;
    for (let i = 0; i < 40; i++) {
      r = await call(page, 'tasks.run', { providerId: pid, prompt });
      if (r.ok || r.code !== 'BUSY') break;
      await new Promise((res) => setTimeout(res, 3000));
    }
    log(kind, 'run:', JSON.stringify(r).slice(0, 160));
    const id = r.data?.id;
    let status = '';
    for (let i = 0; i < 150; i++) {
      const l: any = await call(page, 'tasks.list');
      status = l.data.find((x: any) => x.id === id)?.status ?? '';
      if (['completed', 'failed', 'cancelled'].includes(status)) break;
      await new Promise((res) => setTimeout(res, 2000));
    }
    log(kind, 'status:', status);
    const evs: any = await call(page, 'tasks.events', { taskId: id });
    const reply = (evs.data ?? []).filter((e: any) => e.type === 'model.response').map((e: any) => String(e.summary ?? '')).join('\n');
    log(kind, 'reply still holds an [[open:]] marker:', reply.includes('[[open:'));
    for (const e of evs.data ?? []) log('  event', e.type, String(e.summary ?? '').replace(/\s+/g, ' ').slice(0, 400));
    log(kind, 'tool steps:', JSON.stringify(await page.evaluate(() => (window as any).__steps)));
    const hl = (await page.evaluate(() => (window as any).__hl)) as Array<{ path?: string }>;
    log(kind, 'editor:highlight events:', JSON.stringify(hl));
    const hit = hl.some((h) => String(h.path ?? '').replace(/\\/g, '/').endsWith(expectPath));
    log(kind, hit ? 'PASS' : 'FAIL', `a highlight points at ${expectPath}`);
    if (!hit) process.exitCode = 1;
  }
  await app.close();
  cleanupTempDirs();
})().catch((e) => {
  console.error('FAIL', e);
  process.exit(1);
});
