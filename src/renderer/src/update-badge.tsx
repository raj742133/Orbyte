// Opt-in background update check (Settings > Updates > Check for updates at start). At most once a day it asks GitHub
// for the latest release, using the same app:checkUpdate call as the button, and shows a title-bar badge when a newer
// version exists. With "Download updates in the background" also on, it then downloads and checks the installer
// (app:prepareUpdate); that one installs when Orbyte closes. The badge only opens Settings.
import { useEffect, useState } from 'react';
import { OPEN_SETTINGS_EVENT } from './CommandPalette';

const KEY = 'orbyte:update-checked';
const DAY = 24 * 60 * 60 * 1000;

/** True when the last check is older than a day (or there is none). Exported for tests. */
export function dueForCheck(last: string | null, now: number): boolean {
  const t = last ? Number(last) : NaN;
  return !Number.isFinite(t) || now - t >= DAY || t > now;
}

export function UpdateBadge({ enabled, download = false }: { enabled: boolean; download?: boolean }) {
  const [latest, setLatest] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  // Background download: once a newer version is known, fetch and verify it (the backend skips it if already ready).
  useEffect(() => {
    if (!enabled || !download || !latest) {
      setReady(false);
      return;
    }
    let live = true;
    void window.orbyte?.app?.prepareUpdate?.().then((r) => {
      if (live && r?.ok) setReady(r.data.ready && r.data.version === latest);
    });
    return () => {
      live = false;
    };
  }, [enabled, download, latest]);
  useEffect(() => {
    if (!enabled) {
      setLatest(null);
      return;
    }
    let live = true;
    const t = setTimeout(() => {
      let last: string | null = null;
      try {
        last = localStorage.getItem(KEY);
      } catch {
        /* no storage: check */
      }
      const cached = (() => {
        try {
          return localStorage.getItem(`${KEY}:latest`);
        } catch {
          return null;
        }
      })();
      if (!dueForCheck(last, Date.now())) {
        if (cached) setLatest(cached);
        return;
      }
      void window.orbyte?.app?.checkUpdate?.().then((r) => {
        if (!live || !r?.ok) return;
        try {
          localStorage.setItem(KEY, String(Date.now()));
          if (r.data.newer && r.data.latest) localStorage.setItem(`${KEY}:latest`, r.data.latest);
          else localStorage.removeItem(`${KEY}:latest`);
        } catch {
          /* a convenience */
        }
        setLatest(r.data.newer ? r.data.latest : null);
      });
    }, 8000);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [enabled]);
  if (!enabled || !latest) return null;
  return (
    <button
      type="button"
      className="update-badge"
      data-point="update-badge"
      data-ready={ready ? 'true' : undefined}
      title={ready ? `Orbyte ${latest} is downloaded and checked. It installs when you close Orbyte.` : `Orbyte ${latest} is available. Open Settings to install it.`}
      onClick={() => window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_EVENT))}
    >
      {ready ? `Update ${latest} ready` : `Update ${latest}`}
    </button>
  );
}
