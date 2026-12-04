// Stable, non-reversible id of a folder, stored on every chat (TaskRun.workspaceId). Main process only: the renderer never
// learns absolute paths, so it asks main for "the chats of project X" instead of comparing keys itself.
import { createHash } from 'node:crypto';

export const workspaceKey = (root: string): string => createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0, 16);
