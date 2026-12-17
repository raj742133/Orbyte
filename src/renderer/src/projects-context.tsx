// What the Chat layout's folder tree needs from the app root: every open folder, which one is showing, and each
// folder's own chats. Each project's AssistantPane stays mounted (hidden) when it is not the current one, so opening a
// chat in another folder is "select that folder, then tell its pane which chat to show" via a window event.
import { createContext, useContext } from 'react';
import type { TaskRun } from '../../shared/schemas/agent';
import type { ProjectSummary } from '../../shared/schemas/projects';

export interface ProjectsValue {
  list: ProjectSummary[];
  current: string;
  /** Chats per project id; null while that folder's list is still loading. */
  chats: Record<string, TaskRun[] | null>;
  select: (id: string) => void;
  /** Pick a folder (an empty project is reused). The Chat sidebar's "Open folder" and the bottom strip's "+" share it. */
  add: () => Promise<void>;
  /** Remove a project from the app (the first one just closes its folder). Asks first when agents or terminals are running. */
  remove: (id: string) => Promise<void>;
  /** Rename a project's label in the sidebar; an empty name restores the folder name. */
  rename: (id: string, name: string) => void;
  /** The label shown for a project: its rename, else its folder name. */
  labelOf: (id: string) => string;
  /** Re-read the chat lists now (after a delete, or when a task changes state). */
  refreshChats: () => Promise<void>;
}

export const ProjectsContext = createContext<ProjectsValue | null>(null);
export const useProjects = (): ProjectsValue | null => useContext(ProjectsContext);

export const OPEN_CHAT_EVENT = 'orbyte:open-chat';
export const CHAT_DELETED_EVENT = 'orbyte:chat-deleted';
export interface OpenChatDetail {
  projectId: string;
  /** A chat to show, or null for a fresh one. */
  taskId: string | null;
}

export const openChat = (projectId: string, taskId: string | null): void => {
  window.dispatchEvent(new CustomEvent<OpenChatDetail>(OPEN_CHAT_EVENT, { detail: { projectId, taskId } }));
};
/** Voice "read the summary": the project's Assistant reads its last answer aloud. */
export const SPEAK_LAST_EVENT = 'orbyte:speak-last';
/** Ctrl+L from the editor: put a file/line reference (e.g. @src/a.ts#L12-20) into that project's chat prompt. */
export const INSERT_PROMPT_EVENT = 'orbyte:insert-prompt';
export const insertIntoPrompt = (projectId: string, text: string, send = false): void => {
  window.dispatchEvent(new CustomEvent<{ projectId: string; text: string; send?: boolean }>(INSERT_PROMPT_EVENT, { detail: { projectId, text, ...(send ? { send } : {}) } }));
};
export const announceChatDeleted =(taskId: string): void => {
  window.dispatchEvent(new CustomEvent<{ taskId: string }>(CHAT_DELETED_EVENT, { detail: { taskId } }));
};
