// Orbyte main process: lifecycle, protocol, window, IPC wiring.
import { join, resolve } from 'node:path';
import { app, BrowserWindow, ipcMain, nativeTheme, protocol, safeStorage, session } from 'electron';
import { CHANNELS } from '../shared/ipc/channels';
import type { Settings } from '../shared/schemas/app';
import { createRouter, originOf, type Handlers } from './ipc/router';
import { openDatabase, type OpenResult } from './persistence/db';
import { createAppProtocolHandler } from './protocol';
import { log, redactor } from './redact';
import { createSecretsService } from './secrets';
import { createSettingsService } from './settings';
import { allowedOrigins, APP_ORIGIN, createWindowOptions, hardenSession, hardenWebContents } from './window';

const isDevBuild = import.meta.env.DEV;
const devServerUrl = isDevBuild ? process.env['ELECTRON_RENDERER_URL'] : undefined;
const ALLOWED = allowedOrigins(isDevBuild, devServerUrl);

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

// Test isolation for E2E runs (`electron .`); ignored in packaged builds.
const userDataOverride = app.isPackaged ? undefined : process.env['ORBYTE_USER_DATA_DIR'];
if (userDataOverride) app.setPath('userData', resolve(userDataOverride));

let mainWindow: BrowserWindow | null = null;
let startupMs: number | null = null;

function applyTheme(theme: Settings['theme']): void {
  nativeTheme.themeSource = theme;
}

function createMainWindow(): BrowserWindow {
  // Hardening is applied app-wide in 'web-contents-created'.
  const win = new BrowserWindow(createWindowOptions(join(__dirname, '../preload/index.cjs')));
  win.once('ready-to-show', () => {
    startupMs = Math.round(process.uptime() * 1000);
    log('info', `startup: window ready in ${startupMs} ms`);
    win.show();
  });
  win.on('closed', () => {
    mainWindow = null;
  });
  void win.loadURL(devServerUrl ?? `${APP_ORIGIN}/index.html`);
  return win;
}

function start(store: OpenResult): void {
  // In safe mode the DB is read-only (or null) and the router blocks every write channel.
  const settings = createSettingsService(store.db);
  const secrets = createSecretsService(store.db, safeStorage, redactor);
  // The renderer gets the reason without local paths; the full text stays in the main log.
  const publicReason = store.safeModeReason && redactor.redact(store.safeModeReason).replaceAll(app.getPath('userData'), '<userData>');

  const handlers: Handlers = {
    'app:getInfo': () => ({
      version: app.getVersion(),
      platform: process.platform,
      safeMode: store.safeMode,
      safeModeReason: publicReason,
      // The renderer asks before 'ready-to-show' fires, so fall back to time-to-first-request.
      startupMs: startupMs ?? Math.round(process.uptime() * 1000),
    }),
    'settings:get': () => settings.get(),
    'settings:update': (patch) => {
      const next = settings.update(patch);
      applyTheme(next.theme);
      return next;
    },
    'secrets:status': () => secrets.status(),
    'secrets:list': () => secrets.list(),
    'secrets:store': (req) => secrets.store(req),
    'secrets:delete': ({ id }) => secrets.remove(id),
  };
  const dispatch = createRouter({ handlers, allowedOrigins: ALLOWED, isSafeMode: () => store.safeMode });
  for (const channel of CHANNELS) {
    ipcMain.handle(channel, (event, payload: unknown) => {
      // Only the main window's top-level frame may call IPC; same-origin subframes or other windows may not.
      const trusted = mainWindow !== null && event.sender === mainWindow.webContents && event.senderFrame === event.sender.mainFrame;
      if (!trusted) return { ok: false, code: 'FORBIDDEN_ORIGIN', message: 'Sender not allowed' } as const;
      return dispatch(channel, event.senderFrame?.url, payload);
    });
  }

  applyTheme(settings.get().theme);
  mainWindow = createMainWindow();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.on('web-contents-created', (_e, contents) => hardenWebContents(contents, ALLOWED));

  app.whenReady().then(() => {
    hardenSession(session.defaultSession);
    protocol.handle('app', createAppProtocolHandler(join(__dirname, '../renderer')));
    if (devServerUrl) {
      // Dev-only relaxation for Vite HMR; never part of a production build (ARCHITECTURE §4).
      const dev = originOf(devServerUrl);
      const wsDev = dev?.replace(/^http/, 'ws');
      session.defaultSession.webRequest.onHeadersReceived((details, cb) => {
        cb({
          responseHeaders: {
            ...details.responseHeaders,
            'Content-Security-Policy': [
              `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ${dev} ${wsDev}; object-src 'none'; base-uri 'none'`,
            ],
          },
        });
      });
    }

    const userData = app.getPath('userData');
    let store: OpenResult;
    try {
      store = openDatabase({ file: join(userData, 'orbyte.sqlite'), backupsDir: join(userData, 'backups') });
    } catch (err) {
      store = { db: null, safeMode: true, safeModeReason: `Startup failed: ${err instanceof Error ? err.message : String(err)}`, backupPath: null, version: 0 };
    }
    if (store.safeMode) log('error', `Safe mode: ${store.safeModeReason}`);
    start(store);
  }).catch((err: unknown) => {
    log('error', `Fatal startup error: ${err instanceof Error ? err.message : String(err)}`);
    app.exit(1);
  });

  app.on('window-all-closed', () => app.quit());
}
