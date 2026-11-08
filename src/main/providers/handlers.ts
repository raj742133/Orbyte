// IPC handlers for the provider channels. Kept apart from index.ts so tests wire the real thing.
import type { Handlers } from '../ipc/router';
import type { ProviderRegistry } from './registry';
import { routeTask } from './router';

export type ProviderChannels = 'providers:list' | 'providers:add' | 'providers:remove' | 'providers:setEnabled' | 'providers:route';

export function providerHandlers(registry: ProviderRegistry): Pick<Handlers, ProviderChannels> {
  return {
    'providers:list': () => registry.list(),
    'providers:add': (req) => registry.add(req),
    'providers:remove': ({ id }) => registry.remove(id),
    'providers:setEnabled': ({ id, enabled }) => registry.setEnabled(id, enabled),
    'providers:route': (req) => routeTask(req, registry.list()),
  };
}
