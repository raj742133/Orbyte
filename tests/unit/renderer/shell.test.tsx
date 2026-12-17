// @vitest-environment jsdom
// TESTING.md #11 (renderer): theme switching, settings dialog keyboard behaviour, focusable controls.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrbyteApi } from '../../../src/shared/ipc/api';
import { DEFAULT_SETTINGS, type Settings } from '../../../src/shared/schemas/app';
import { App } from '../../../src/renderer/src/App';
import { createAppStore } from '../../../src/renderer/src/store';
import { applyAppearance, resolveTheme } from '../../../src/renderer/src/theme';

function fakeApi(initial: Settings = DEFAULT_SETTINGS, failUpdate = false): OrbyteApi {
  let current = initial;
  const ok = <T,>(data: T) => Promise.resolve({ ok: true as const, data });
  return {
    app: { getInfo: () => ok({ version: '0.1.0', platform: 'win32', safeMode: false, safeModeReason: null, startupMs: 321 }) },
    settings: {
      get: () => ok(current),
      update: (patch: Partial<Settings>) => {
        if (failUpdate) return Promise.resolve({ ok: false as const, code: 'SAFE_MODE' as const, message: 'Orbyte is in read-only safe mode' });
        current = { ...current, ...patch };
        return ok(current);
      },
    },
    secrets: {
      status: () => ok({ available: true }),
      list: () => ok([]),
      store: vi.fn(),
      delete: vi.fn(),
    },
  } as unknown as OrbyteApi;
}

let prefersDark = true;
beforeEach(() => {
  prefersDark = true;
  const gh = () => Promise.resolve({ ok: true as const, data: { configured: false, phase: 'signedOut', login: null, userCode: null, error: null } });
  (window as unknown as { orbyte: unknown }).orbyte = { github: { status: gh, signIn: gh, cancelSignIn: gh, signOut: gh } };
  window.matchMedia = vi.fn().mockImplementation(() => ({
    get matches() {
      return prefersDark;
    },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })) as unknown as typeof window.matchMedia;
});
afterEach(cleanup);

async function renderApp(api = fakeApi()) {
  const useStore = createAppStore(api);
  await act(() => useStore.getState().load());
  render(<App useStore={useStore} />);
  return useStore;
}

describe('resolveTheme / applyAppearance', () => {
  it('resolves system from the OS preference', () => {
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
    expect(resolveTheme('light', true)).toBe('light');
  });

  it('writes data-theme and data-accent on the root', () => {
    const root = document.createElement('html');
    applyAppearance({ theme: 'light', accent: 'teal', autoDraft: true, autoFetch: true, githubClientId: '', ideBridge: true, leanChat: true, autoCompact: true, compactAt: 75, voiceCommands: true, voiceKey: 'Ctrl+Alt+Space', updateCheck: false, updateDownload: false, extensions: {}, editor: { wordWrap: false, minimap: false, fontSize: 13, tabSize: 2, autoSave: 'off', stickyScroll: true } }, root);
    expect(root.dataset['theme']).toBe('light');
    expect(root.dataset['accent']).toBe('teal');
  });
});

describe('workbench shell', () => {
  it('leaves "Loading…" when app info fails or the bridge rejects', async () => {
    const failing = fakeApi();
    (failing.app as { getInfo: unknown }).getInfo = () => Promise.resolve({ ok: false, code: 'INTERNAL', message: '' });
    await renderApp(failing);
    expect(screen.getByRole('status').textContent).toContain('Unknown version');
    cleanup();

    const rejecting = fakeApi();
    (rejecting.app as { getInfo: unknown }).getInfo = () => Promise.reject(new Error('bridge gone'));
    const store = await renderApp(rejecting);
    expect(screen.getByRole('status').textContent).toContain('Unknown version');
    expect(store.getState().error).toBe('Settings could not be loaded.');
  });

  it('renders the labelled regions and status bar', async () => {
    await renderApp();
    for (const name of ['Explorer', 'Assistant', 'Terminal']) expect(screen.getByRole('region', { name })).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Preview' })).toBeNull();
    expect(screen.getByRole('main', { name: 'Editor' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'Orbyte' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('v0.1.0');
    expect(screen.getByText('Started in 321 ms')).toBeTruthy();
  });

  it('switches Dark/Light/System and accent through settings', async () => {
    await renderApp();
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    const dialog = screen.getByRole('dialog', { name: 'Settings' });
    expect(dialog).toBeTruthy();

    await act(async () => fireEvent.click(screen.getByRole('radio', { name: 'light' })));
    await waitFor(() => expect(document.documentElement.dataset['theme']).toBe('light'));

    await act(async () => fireEvent.click(screen.getByRole('radio', { name: 'dark' })));
    await waitFor(() => expect(document.documentElement.dataset['theme']).toBe('dark'));

    prefersDark = false;
    await act(async () => fireEvent.click(screen.getByRole('radio', { name: 'system' })));
    await waitFor(() => expect(document.documentElement.dataset['theme']).toBe('light'));

    await act(async () => fireEvent.click(screen.getByRole('radio', { name: 'purple' })));
    await waitFor(() => expect(document.documentElement.dataset['accent']).toBe('purple'));
  });

  it('moves focus into the dialog, closes on Escape and returns focus to the trigger', async () => {
    await renderApp();
    const trigger = screen.getByRole('button', { name: 'Settings' });
    trigger.focus();
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(screen.getByRole('radio', { name: 'system' }));

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('closes on an outside click', async () => {
    await renderApp();
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    fireEvent.pointerDown(screen.getByRole('main', { name: 'Editor' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows the error when a write is refused', async () => {
    await renderApp(fakeApi(DEFAULT_SETTINGS, true));
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    await act(async () => fireEvent.click(screen.getByRole('radio', { name: 'dark' })));
    expect((await screen.findByRole('alert')).textContent).toContain('safe mode');
  });

  it('every interactive control is keyboard focusable', async () => {
    await renderApp();
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    for (const el of [...screen.getAllByRole('radio'), ...screen.getAllByRole('button')]) {
      expect(el.tabIndex).toBeGreaterThanOrEqual(0);
    }
  });
});
