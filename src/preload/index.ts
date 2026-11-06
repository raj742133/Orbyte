// Sandboxed preload: exposes only the contract channels as window.orbyte.<namespace>.<method>(arg).
// No raw ipcRenderer, no events, no Node APIs cross the bridge.
import { contextBridge, ipcRenderer } from 'electron';
import { CHANNELS } from '../shared/ipc/channels';

type Fn = (arg?: unknown) => Promise<unknown>;
const api: Record<string, Record<string, Fn>> = {};

for (const channel of CHANNELS) {
  const [ns, method] = channel.split(':') as [string, string];
  (api[ns] ??= {})[method] = (arg?: unknown) => ipcRenderer.invoke(channel, arg);
}
for (const ns of Object.values(api)) Object.freeze(ns);

contextBridge.exposeInMainWorld('orbyte', Object.freeze(api));
