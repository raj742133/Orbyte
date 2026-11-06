// Sandboxed preload: exposes only the contract channels as window.orbyte.<namespace>.<method>(arg).
// Plus window.orbyte.events.on(name, cb) for the allowlisted main->renderer events. No raw ipcRenderer, no Node APIs.
import { contextBridge, ipcRenderer } from 'electron';
import { CHANNELS, EVENTS } from '../shared/ipc/channels';

type Fn = (arg?: unknown) => Promise<unknown>;
const api: Record<string, Record<string, Fn>> = {};

for (const channel of CHANNELS) {
  const [ns, method] = channel.split(':') as [string, string];
  (api[ns] ??= {})[method] = (arg?: unknown) => ipcRenderer.invoke(channel, arg);
}
const events = {
  /** Subscribes to an allowlisted event; returns an unsubscribe function. The callback gets the payload only. */
  on(name: unknown, cb: unknown): () => void {
    if (typeof name !== 'string' || !(EVENTS as readonly string[]).includes(name) || typeof cb !== 'function') {
      throw new TypeError('Unknown event');
    }
    const listener = (_e: unknown, payload: unknown) => (cb as (p: unknown) => void)(payload);
    ipcRenderer.on(name, listener);
    return () => void ipcRenderer.removeListener(name, listener);
  },
};
(api as Record<string, unknown>)['events'] = events;
for (const ns of Object.values(api)) Object.freeze(ns);

contextBridge.exposeInMainWorld('orbyte', Object.freeze(api));
