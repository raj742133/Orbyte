// "Check for updates" (Settings): one user-initiated, unauthenticated GET to this repository's latest GitHub release.
// Nothing is downloaded or installed; the result only says whether a newer version exists and where its page is.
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
