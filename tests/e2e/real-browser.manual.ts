// Manual check (needs internet): loads real sites in the Browser tab with a throw-away profile and reports what each page shows.
// Not part of the automated suite. Run: npm run build && env -u ELECTRON_RUN_AS_NODE npx tsx tests/e2e/real-browser.manual.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from '@playwright/test';
import { makeTempDir } from '../fixtures/temp-dirs';

async function main(): Promise<void> {
  const base = makeTempDir(join(tmpdir(), 'orbyte-real-browser-'));
  const ws = join(base, 'fixture');
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'readme.txt'), 'hi');
  const env = { ...process.env, ORBYTE_USER_DATA_DIR: join(base, 'userdata'), ORBYTE_E2E_WORKSPACE: ws } as Record<string, string>;
  delete env['ELECTRON_RENDERER_URL'];
  delete env['ELECTRON_RUN_AS_NODE'];
  const app = await electron.launch({ args: ['.'], env });
  const page = await app.firstWindow();
  await page.waitForSelector('.workbench');
  await page.getByRole('button', { name: 'Open folder' }).click();
  await page.getByRole('button', { name: 'Go to Browser' }).click();
  const report: string[] = [];
  for (const site of ['https://www.youtube.com/', 'https://music.youtube.com/', 'https://www.amazon.com/', 'https://accounts.google.com/signin']) {
    const address = page.getByLabel('Browser address or search');
    await address.fill(site);
    await address.press('Enter');
    await page.waitForTimeout(9000);
    const info = await app.evaluate(async ({ BrowserWindow }) => {
      const kids = BrowserWindow.getAllWindows()[0]!.contentView.children as unknown as Array<{ getVisible(): boolean; webContents: { getURL(): string; getTitle(): string; executeJavaScript(s: string): Promise<string> } }>;
      const v = kids.find((k) => k.getVisible());
      if (!v) return 'no visible view';
      const text = await v.webContents.executeJavaScript('document.body ? document.body.innerText.slice(0, 160).replace(/\s+/g, " ") : ""');
      const media = await v.webContents.executeJavaScript('JSON.stringify({h264: document.createElement("video").canPlayType("video/mp4; codecs=avc1.42E01E"), vp9: document.createElement("video").canPlayType("video/webm; codecs=vp9"), widevine: typeof navigator.requestMediaKeySystemAccess})');
      return `${v.webContents.getURL()} | ${v.webContents.getTitle()} | ${text} | ${media}`;
    });
    report.push(`${site} -> ${info}`);
  }
  console.log(report.join('\n'));
  await app.close();
}
void main().catch((e) => {
  console.error(e);
  process.exit(1);
});
