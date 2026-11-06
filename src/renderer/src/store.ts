import { create } from 'zustand';
import { DEFAULT_SETTINGS, type AppInfo, type Settings, type SettingsPatch } from '../../shared/schemas/app';
import type { OrbyteApi } from '../../shared/ipc/api';

interface AppState {
  settings: Settings;
  info: AppInfo | null;
  loaded: boolean;
  error: string | null;
  load(): Promise<void>;
  update(patch: SettingsPatch): Promise<void>;
}

export function createAppStore(api: OrbyteApi) {
  return create<AppState>((set) => ({
    settings: DEFAULT_SETTINGS,
    info: null,
    loaded: false,
    error: null,
    async load() {
      try {
        const [settings, info] = await Promise.all([api.settings.get(), api.app.getInfo()]);
        set({
          loaded: true,
          settings: settings.ok ? settings.data : DEFAULT_SETTINGS,
          info: info.ok ? info.data : null,
          error: settings.ok ? null : settings.message || 'Settings could not be loaded.',
        });
      } catch {
        set({ loaded: true, error: 'Settings could not be loaded.' });
      }
    },
    async update(patch) {
      const res = await api.settings.update(patch);
      set(res.ok ? { settings: res.data, error: null } : { error: res.message || 'Settings could not be saved.' });
    },
  }));
}

export type AppStore = ReturnType<typeof createAppStore>;
