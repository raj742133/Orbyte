import { GO_PANE_EVENT } from './app-shortcuts';

/** Show the editor in the layout on screen (IDE: the workspace; Agent: the Code side pane). For actions that open a file. */
export const showEditor = (): void => void window.dispatchEvent(new CustomEvent(GO_PANE_EVENT, { detail: { area: 'editor' } }));

/**
 * The agent pointed at code or changed a file in project `projectId`: bring that project's Code tab forward in the Agent
 * layout without taking focus from the chat. Ignored by every other project, and by the IDE layout (its editor is already
 * the main area; switching views there would interrupt).
 */
export const showEditorAuto = (projectId: string): void =>
  void window.dispatchEvent(new CustomEvent(GO_PANE_EVENT, { detail: { area: 'editor', auto: true, projectId } }));
