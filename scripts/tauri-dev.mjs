// `npm run dev:tauri`: the Tauri app with the renderer served by Vite (hot reload), like `npm run dev` for Electron.
// 1. Starts the renderer dev server alone (electron-vite --rendererOnly) and waits for it on localhost:5173, the
//    devUrl in rust/app/tauri.conf.json (Tauri treats that origin as the app's own only in dev builds).
// 2. Builds the dev variant of the app (no custom-protocol feature: the UI comes from devUrl), keeps it as
//    orbyte-dev.exe, and rebuilds the normal orbyte.exe that the UI tests and `cargo build -p orbyte` expect.
// 3. Runs orbyte-dev.exe; closing the app stops the server, and Ctrl+C stops both.
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const rust = join(root, 'rust');
const PORT = 5173;
const busy = () => new Promise((ok) => { const s = createConnection({ host: 'localhost', port: PORT }); s.once('connect', () => (s.destroy(), ok(true))); s.once('error', () => ok(false)); });

if (await busy()) {
  console.error(`Port ${PORT} is in use. Stop whatever runs there (another dev server?) and try again.`);
  process.exit(1);
}
const vite = spawn('npx', ['electron-vite', 'dev', '--rendererOnly'], { cwd: root, shell: true, stdio: ['ignore', 'pipe', 'inherit'] });
const stop = () => { if (vite.exitCode === null) spawnSync('taskkill', ['/pid', String(vite.pid), '/t', '/f'], { stdio: 'ignore' }); };
process.on('SIGINT', () => (stop(), process.exit(130)));
vite.stdout.on('data', (d) => process.stdout.write(d));
const started = Date.now();
while (!(await busy())) {
  if (vite.exitCode !== null || Date.now() - started > 60_000) {
    console.error(`The renderer dev server did not start on port ${PORT}.`);
    stop();
    process.exit(1);
  }
  await new Promise((r) => setTimeout(r, 300));
}

const cargo = (args) => spawnSync('cargo', args, { cwd: rust, stdio: 'inherit', shell: true }).status === 0;
if (!cargo(['build', '-p', 'orbyte', '--no-default-features', '--features', 'voice'])) (stop(), process.exit(1));
const exe = join(rust, 'target', 'debug', 'orbyte.exe');
const devExe = join(rust, 'target', 'debug', 'orbyte-dev.exe');
copyFileSync(exe, devExe);
if (!cargo(['build', '-p', 'orbyte'])) (stop(), process.exit(1));

const app = spawn(devExe, [], { cwd: rust, stdio: 'inherit' });
app.on('exit', (code) => (stop(), process.exit(code ?? 0)));
