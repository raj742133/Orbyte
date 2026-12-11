// "Check for updates" (Settings): one user-initiated, unauthenticated GET to this repository's latest GitHub release.
// Checking downloads nothing. "Install update" (a separate click) downloads this platform's installer from the same
// release, only from this repository's release-download URLs, and launches it after a native confirmation.
export const UPDATE_REPO = 'raj742133/Orbyte';

/** -1, 0 or 1 comparing dotted versions ("v1.2.0" == "1.2"); pre-release tails are ignored. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.trim().replace(/^v/i, '').split(/[-+]/)[0]!.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

export type UpdateInfo = { current: string; latest: string | null; newer: boolean; url: string | null; note: string | null };
export type UpdateAsset = { name: string; url: string; size: number };
export const MAX_INSTALLER_BYTES = 400 * 1024 * 1024;
const INSTALLER = { win32: /\.exe$/i, darwin: /\.dmg$/i, linux: /\.AppImage$/i } as Record<string, RegExp>;

/** This platform's installer among a release's assets: right extension, served from this repository's releases, sane size. */
export function pickInstaller(assets: unknown, platform: string = process.platform): UpdateAsset | null {
  const re = INSTALLER[platform];
  if (!re || !Array.isArray(assets)) return null;
  for (const a of assets as { name?: unknown; browser_download_url?: unknown; size?: unknown }[]) {
    const name = typeof a?.name === 'string' ? a.name : '';
    const url = typeof a?.browser_download_url === 'string' ? a.browser_download_url : '';
    const size = typeof a?.size === 'number' ? a.size : 0;
    if (!re.test(name) || /blockmap/i.test(name) || /[\\/]/.test(name) || name.length > 120) continue;
    if (!url.startsWith(`https://github.com/${UPDATE_REPO}/releases/download/`)) continue;
    if (size <= 0 || size > MAX_INSTALLER_BYTES) continue;
    return { name, url, size };
  }
  return null;
}

/** The latest release's installer for this platform, when it is newer than `current`. */
export async function latestInstaller(current: string, fetchImpl: typeof fetch = fetch): Promise<{ version: string; asset: UpdateAsset } | null> {
  const res = await fetchImpl(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'Orbyte-IDE' }, redirect: 'error', signal: AbortSignal.timeout(10_000) });
  if (!res.ok) return null;
  const body = (await res.json().catch(() => null)) as { tag_name?: unknown; assets?: unknown } | null;
  const tag = typeof body?.tag_name === 'string' ? body.tag_name.slice(0, 40) : null;
  if (!tag || compareVersions(tag, current) <= 0) return null;
  const asset = pickInstaller(body?.assets);
  return asset ? { version: tag.replace(/^v/i, ''), asset } : null;
}

export async function checkForUpdate(current: string, fetchImpl: typeof fetch = fetch): Promise<UpdateInfo> {
  const none = (note: string): UpdateInfo => ({ current, latest: null, newer: false, url: null, note });
  let res: Response;
  try {
    res = await fetchImpl(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'Orbyte-IDE' },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return none('Could not reach GitHub. Check your connection and try again.');
  }
  if (res.status === 404) return none('No releases have been published yet.');
  if (!res.ok) return none(`GitHub answered ${res.status}. Try again later.`);
  const body = (await res.json().catch(() => null)) as { tag_name?: unknown; html_url?: unknown } | null;
  const tag = typeof body?.tag_name === 'string' ? body.tag_name.slice(0, 40) : null;
  if (!tag) return none('The latest release has no version tag.');
  const url = typeof body?.html_url === 'string' && body.html_url.startsWith(`https://github.com/${UPDATE_REPO}/`) ? body.html_url : null;
  const newer = compareVersions(tag, current) > 0;
  return { current, latest: tag.replace(/^v/i, ''), newer, url, note: newer ? null : 'You have the latest version.' };
}

/** Streams the installer to `dir`, refusing anything larger than the release said or than the cap. Returns its path. */
export async function downloadInstaller(asset: UpdateAsset, dir: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const { mkdir, rm } = await import('node:fs/promises');
  const { createWriteStream } = await import('node:fs');
  const { join } = await import('node:path');
  await mkdir(dir, { recursive: true });
  const file = join(dir, asset.name);
  const res = await fetchImpl(asset.url, { headers: { 'user-agent': 'Orbyte-IDE' }, signal: AbortSignal.timeout(10 * 60_000) });
  if (!res.ok || !res.body) throw new Error(`The download failed (${res.status}).`);
  const out = createWriteStream(file);
  let got = 0;
  try {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.byteLength;
      if (got > asset.size || got > MAX_INSTALLER_BYTES) throw new Error('The download was larger than the release said; it was discarded.');
      if (!out.write(value)) await new Promise<void>((r) => out.once('drain', () => r()));
    }
    await new Promise<void>((r, j) => out.end((e?: Error | null) => (e ? j(e) : r())));
    if (got !== asset.size) throw new Error('The download was incomplete; it was discarded.');
    return file;
  } catch (e) {
    out.destroy();
    await rm(file, { force: true });
    throw e;
  }
}
