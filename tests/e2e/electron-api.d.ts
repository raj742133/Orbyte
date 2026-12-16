// The specs drive the app through Playwright's Electron API (`app.evaluate(({ ipcMain, BrowserWindow, dialog }) => ...)`),
// which tests/e2e-tauri/patch.cjs answers with the Tauri app. Playwright types those callbacks as
// `typeof import('electron')`; the electron package is gone, so this declares the part the harness implements.
declare module 'electron' {
  interface Rectangle {
    x: number;
    y: number;
    width: number;
    height: number;
  }
  interface IpcMainInvokeEvent {
    sender: unknown;
  }
  interface NativeImage {
    toPNG(): Buffer;
    isEmpty(): boolean;
    getSize(): { width: number; height: number };
  }
  interface WebContents {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    executeJavaScript(code: string, userGesture?: boolean): Promise<any>;
    getURL(): string;
    getTitle(): string;
    send(channel: string, ...args: unknown[]): void;
    sendInputEvent(event: object): void;
    focus(): void;
    capturePage(): Promise<NativeImage>;
    setZoomFactor(factor: number): void;
  }
  class BrowserWindow {
    static getAllWindows(): BrowserWindow[];
    static getFocusedWindow(): BrowserWindow | null;
    id: number;
    /** The window title (the harness reads it from the Tauri window). */
    title: string;
    webContents: WebContents;
    /** Child views (web pages, previews); specs cast the entries to the members they use. */
    contentView: { children: unknown[] };
    getParentWindow(): BrowserWindow | null;
    getBounds(): Rectangle;
    setSize(width: number, height: number): void;
    focus(): void;
    close(): void;
    destroy(): void;
  }
  const ipcMain: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: any[]) => unknown): void;
    removeHandler(channel: string): void;
  };
  const dialog: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    showMessageBox: (...args: any[]) => Promise<{ response: number; checkboxChecked?: boolean }>;
  };
  const app: {
    isPackaged: boolean;
    getPath(name: string): string;
    commandLine: { getSwitchValue(name: string): string };
  };
}
