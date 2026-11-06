import type { OrbyteBridge } from '../../shared/ipc/api';

declare global {
  interface Window {
    readonly orbyte: OrbyteBridge;
  }
}
