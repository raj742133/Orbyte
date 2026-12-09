// On-screen pointer: a ring and an arrow drawn around a piece of Orbyte's own UI for a few seconds. Used by the command
// bar's answers about the app, by the agent's point_at MCP tool (Claude Code) and by Antigravity's `[[point:id]]` marker.
// Targets are a fixed list of ids, never selectors: model output picks an id, the renderer maps ids to its own elements.
// Labels are model or app text and are shown as plain text only.
import { z } from 'zod';

/** Every UI element an answer or an agent can point at, with what it is (the tool description lists these). */
export const POINT_TARGETS = {
  'board-tab': 'Board: Excalidraw boards in drawings/ (Agent layout: a tab in the top bar; IDE: the dock)',
  'browser-tab': 'Browser: the built-in web browser',
  'notes-tab': 'Notes: NOTES.md, Today, To-dos (TODO.md) and Notion sync',
  'code-tab': 'Code: file tree and editor',
  'changes-tab': 'Changes & Git: what a chat changed, per-change revert, source control',
  'source-control': 'Source Control (IDE dock) or the Git tab of Changes & Git (Agent layout)',
  'terminal-button': 'Terminal: show or hide it (Ctrl+`)',
  'assistant': 'Assistant: the chat with the agent',
  'skills-tab': 'Skills (under More)',
  'missions-tab': 'Missions: Mission Control (under More)',
  'help-tab': 'Help: the guide and keyboard shortcuts (under More, or F1)',
  'more-views': 'More views (⋯): Skills, Missions, Help and the rest',
  'settings-button': 'Settings (theme, agents, voice commands, memory, Claude Code options)',
  'layout-toggle': 'IDE / Agent layout switch',
  'status-line': 'Session status line at the bottom: chats working, waiting for you, or finished',
  'sidebar': 'Agent layout sidebar: projects and their chats',
  'composer': 'The message box where you write to the agent',
  'menu-bar': 'File / Edit / View / Help menus',
  'project-tabs': 'IDE layout project tabs',
} as const;
export type PointTarget = keyof typeof POINT_TARGETS;
export const POINT_TARGET_IDS = Object.keys(POINT_TARGETS) as PointTarget[];

/** A request to the renderer's pointer: a registry id, or "session:<chat id>" for one chat (row, else status chip). */
export interface PointRequest {
  target: string;
  label?: string;
}

/** point_at tool arguments (and the parsed `[[point:id|label]]` marker). */
export const PointArgs = z
  .object({
    target: z.enum(POINT_TARGET_IDS as [PointTarget, ...PointTarget[]]),
    label: z.string().trim().min(1).max(80).optional(),
  })
  .strict();
export type PointArgs = z.infer<typeof PointArgs>;

/** Main -> renderer `ui:point`. The renderer draws it only when `projectId` is the project on screen. */
export const UiPointEvent = z
  .object({
    projectId: z.string().min(1).max(64),
    target: PointArgs.shape.target,
    label: z.string().max(80).optional(),
    at: z.number(),
  })
  .strict();
export type UiPointEvent = z.infer<typeof UiPointEvent>;
