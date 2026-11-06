import type { Settings } from '../../shared/schemas/app';

export type ResolvedTheme = 'dark' | 'light';

export function resolveTheme(theme: Settings['theme'], prefersDark: boolean): ResolvedTheme {
  if (theme === 'system') return prefersDark ? 'dark' : 'light';
  return theme;
}

/** Applies theme + accent to <html>; returns a cleanup for the system-theme listener. */
export function applyAppearance(settings: Settings, root: HTMLElement = document.documentElement): () => void {
  const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
  const apply = () => {
    root.dataset['theme'] = resolveTheme(settings.theme, mq?.matches ?? true);
    root.dataset['accent'] = settings.accent;
  };
  apply();
  if (settings.theme !== 'system' || !mq) return () => {};
  mq.addEventListener('change', apply);
  return () => mq.removeEventListener('change', apply);
}
