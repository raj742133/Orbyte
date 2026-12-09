import type { ClaudeItem } from '../../shared/schemas/skills';

/** The skillOverrides key Claude Code matches: a plugin skill by its qualified "<plugin>:<skill>" name, others by name. */
export const skillKey = (i: Pick<ClaudeItem, 'origin' | 'plugin' | 'name'>): string => (i.origin === 'plugin' && i.plugin ? `${i.plugin}:${i.name}` : i.name);
