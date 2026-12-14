// Which extensions are on, for any renderer module. main.tsx binds the app store once; components use useExt(id),
// editor code that runs outside React uses extOn(id). Choices are saved in settings (`extensions`), defaults otherwise.
import { useSyncExternalStore } from 'react';
import { isExtensionOn, type ExtensionId, type ExtensionState } from '../../shared/extensions';
import type { AppStore } from './store';

let store: AppStore | null = null;
export function bindExtensionStore(s: AppStore): void {
  store = s;
}

const current = (): ExtensionState => store?.getState().settings.extensions ?? {};
export function extOn(id: ExtensionId): boolean {
  return isExtensionOn(current(), id);
}
const subscribe = (cb: () => void) => store?.subscribe(cb) ?? (() => undefined);
export function useExt(id: ExtensionId): boolean {
  return useSyncExternalStore(subscribe, () => extOn(id), () => extOn(id));
}
export function useExtensionState(): ExtensionState {
  return useSyncExternalStore(subscribe, current, current);
}
export async function setExt(id: ExtensionId, on: boolean): Promise<void> {
  if (!store) return;
  await store.getState().update({ extensions: { ...current(), [id]: on } });
}
/** Runs cb whenever any extension switch changes (for editor registrations made outside React). */
export function onExtensionsChanged(cb: () => void): () => void {
  let last = current();
  return subscribe(() => {
    const now = current();
    if (now !== last) {
      last = now;
      cb();
    }
  });
}
