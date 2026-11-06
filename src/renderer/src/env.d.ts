import type { OrbyteApi } from '../../shared/ipc/api';

declare global {
  interface Window {
    readonly orbyte: OrbyteApi;
  }
}
