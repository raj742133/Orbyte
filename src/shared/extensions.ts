// Orbyte's extensions: built-in features named after the VS Code extensions people know, each one switchable in the
// Extensions view. Orbyte is not VS Code and cannot run VS Code extensions (no extension host); every entry here is
// Orbyte's own implementation of the same job, and `does` says exactly what that is. Pure data, shared by main and
// renderer.
import { z } from 'zod';

export const EXTENSION_IDS = [
  'prettier',
  'eslint',
  'reactSnippets',
  'tailwind',
  'restClient',
  'autoRenameTag',
  'pathIntellisense',
  'flutter',
  'dart',
  'reactNative',
  'expo',
  'docker',
  'python',
  'pylance',
  'jupyter',
  'copilot',
  'continue',
  'cline',
  'gitlens',
  'gitGraph',
  'errorLens',
  'playwrightTests',
  'sqltools',
  'excel',
  'powerpoint',
  'word',
  'images',
] as const;
export const ExtensionId = z.enum(EXTENSION_IDS);
export type ExtensionId = z.infer<typeof ExtensionId>;

export type ExtensionCategory = 'Formatting' | 'Editing' | 'Web' | 'Mobile' | 'Languages' | 'Git' | 'Tools' | 'AI' | 'Viewers';

export interface ExtensionDef {
  id: ExtensionId;
  /** The name users know it by. */
  name: string;
  category: ExtensionCategory;
  /** One line: what it is for. */
  summary: string;
  /** What Orbyte's built-in version actually does. */
  does: string;
  /** Software that must be installed on the computer for it to work, if any. */
  needs?: string;
  /** Runs the project's own tools (code from the open folder) when used. */
  runsProjectCode?: boolean;
  defaultOn: boolean;
}

export const EXTENSIONS: readonly ExtensionDef[] = [
  { id: 'prettier', name: 'Prettier', category: 'Formatting', summary: 'Code formatter', does: 'Format Document (Shift+Alt+F) and format on save for JS, TS, JSX, CSS, SCSS, LESS, HTML, JSON, YAML, Markdown and GraphQL, using the project’s .prettierrc when there is one. Prettier is built in; nothing from the project runs.', defaultOn: true },
  { id: 'eslint', name: 'ESLint', category: 'Formatting', summary: 'Lint JavaScript and TypeScript', does: 'Runs the project’s own ESLint on the file when you save it and shows the problems in the editor and the Problems list.', needs: 'ESLint installed in the project (node_modules)', runsProjectCode: true, defaultOn: false },
  { id: 'reactSnippets', name: 'ES7+ React/Redux snippets', category: 'Editing', summary: 'React, Redux and hooks snippets', does: 'Snippet suggestions such as rafce, rfc, useState (us), useEffect (uef), imr, imp and redux slice templates in JS/TS/JSX/TSX files.', defaultOn: true },
  { id: 'tailwind', name: 'Tailwind CSS IntelliSense', category: 'Web', summary: 'Tailwind class suggestions', does: 'Suggests Tailwind utility classes inside class and className strings, with colour swatches for colour classes.', defaultOn: true },
  { id: 'restClient', name: 'Thunder Client', category: 'Tools', summary: 'REST API client', does: 'A REST client panel: send GET/POST/PUT/PATCH/DELETE requests with headers and a body, see status, time, headers and the formatted response, and keep a history.', defaultOn: true },
  { id: 'autoRenameTag', name: 'Auto Rename Tag', category: 'Editing', summary: 'Rename paired HTML/JSX tags', does: 'Renaming an opening HTML, XML or JSX tag renames its closing tag as you type (linked editing).', defaultOn: true },
  { id: 'pathIntellisense', name: 'Path Intellisense', category: 'Editing', summary: 'Complete file paths', does: 'Completes file and folder names inside import paths and other strings that start with ./, ../ or /.', defaultOn: true },
  { id: 'flutter', name: 'Flutter', category: 'Mobile', summary: 'Flutter commands', does: 'Flutter commands (doctor, devices, pub get, run, build apk/web), one click each, run in this project’s Terminal.', needs: 'Flutter SDK', runsProjectCode: true, defaultOn: false },
  { id: 'dart', name: 'Dart', category: 'Languages', summary: 'Dart language', does: 'Dart syntax colouring (always on), plus dart format, analyze, run and pub get for the open file or project, run in the Terminal.', needs: 'Dart SDK for format and analyze', defaultOn: false },
  { id: 'reactNative', name: 'React Native Tools', category: 'Mobile', summary: 'React Native commands', does: 'React Native commands (start Metro, run Android, run iOS, doctor), one click each, run in this project’s Terminal.', needs: 'Node.js; Android SDK or Xcode for devices', runsProjectCode: true, defaultOn: false },
  { id: 'expo', name: 'Expo Tools', category: 'Mobile', summary: 'Expo commands', does: 'Expo commands (start, Android, iOS, web, prebuild, doctor), one click each, run in this project’s Terminal.', needs: 'Node.js', runsProjectCode: true, defaultOn: false },
  { id: 'docker', name: 'Docker', category: 'Tools', summary: 'Containers and images', does: 'A Docker panel listing containers and images, with start, stop, restart, logs and remove, and Dockerfile/compose syntax colouring.', needs: 'Docker Desktop or the docker CLI', defaultOn: false },
  { id: 'python', name: 'Python', category: 'Languages', summary: 'Run and check Python', does: 'Run or syntax-check the open Python file, create a .venv and install requirements, using the interpreter you pick (PATH, py launcher or .venv), all in the Terminal.', needs: 'Python', runsProjectCode: true, defaultOn: false },
  { id: 'pylance', name: 'Pylance', category: 'Languages', summary: 'Python type checking', does: 'Type checking with Pyright (the engine Pylance is built on) for the project or the open file, run in the Terminal; it can install pyright into .venv. Pylance itself is Microsoft-only and cannot ship in another editor.', needs: 'pyright', runsProjectCode: true, defaultOn: false },
  { id: 'jupyter', name: 'Jupyter', category: 'Viewers', summary: 'Open notebooks', does: 'Opens .ipynb notebooks as cells with their saved outputs (text, tables and images). Running cells is not built in.', defaultOn: true },
  { id: 'copilot', name: 'GitHub Copilot', category: 'AI', summary: 'Inline AI suggestions', does: 'Inline code suggestions from the assistant you already use (Claude Code): press Alt+\\ to ask for one at the cursor, Tab to accept. GitHub Copilot’s own service needs its own sign-in and is not built in.', needs: 'Claude Code CLI signed in', defaultOn: false },
  { id: 'continue', name: 'Continue', category: 'AI', summary: 'AI chat and edits', does: 'Orbyte’s Assistant already covers this: chat about code, select code and press Ctrl+L to ask about it, and get edits as reviewable diffs. Turning this on adds an “Ask the Assistant” item to the editor’s right-click menu.', defaultOn: true },
  { id: 'cline', name: 'Cline', category: 'AI', summary: 'Autonomous coding agent', does: 'Orbyte’s Edit mode already covers this: the agent edits files and runs commands with your approval. Turning this on adds “Fix with the agent” to the editor’s right-click menu for the selection.', defaultOn: true },
  { id: 'gitlens', name: 'GitLens', category: 'Git', summary: 'Inline blame', does: 'Shows who last changed the current line, when, and the commit message, at the end of the line.', needs: 'Git', defaultOn: true },
  { id: 'gitGraph', name: 'Git Graph', category: 'Git', summary: 'Commit graph', does: 'A Git Graph view of the repository’s branches and commits, with each commit’s files.', needs: 'Git', defaultOn: true },
  { id: 'errorLens', name: 'Error Lens', category: 'Editing', summary: 'Problems inline', does: 'Shows each error and warning message at the end of its line, coloured by severity.', defaultOn: true },
  { id: 'playwrightTests', name: 'Playwright Test for VS Code', category: 'Tools', summary: 'Run Playwright tests', does: 'Lists the project’s Playwright tests and runs one, a file or all of them, showing pass/fail per test. (The agent’s browser testing tools are separate and always available.)', needs: '@playwright/test in the project', runsProjectCode: true, defaultOn: false },
  { id: 'sqltools', name: 'SQLTools', category: 'Tools', summary: 'Query databases', does: 'Opens SQLite databases (.db, .sqlite) from the project: browse tables and run SQL queries. Databases are opened read-only, so a query can never change them.', defaultOn: true },
  { id: 'excel', name: 'Excel', category: 'Viewers', summary: 'Open spreadsheets', does: 'Opens .xlsx and .csv files as a spreadsheet grid with one tab per sheet.', defaultOn: true },
  { id: 'powerpoint', name: 'PowerPoint', category: 'Viewers', summary: 'Open presentations', does: 'Opens .pptx files as a list of slides with their text and pictures.', defaultOn: true },
  { id: 'word', name: 'Word', category: 'Viewers', summary: 'Open documents', does: 'Opens .docx files as a formatted, read-only document.', defaultOn: true },
  { id: 'images', name: 'Images', category: 'Viewers', summary: 'View images', does: 'Opens PNG, JPEG, GIF, WebP, BMP, ICO and SVG files in the editor area, with zoom and the image size.', defaultOn: true },
];

export const EXTENSION_BY_ID: Readonly<Record<ExtensionId, ExtensionDef>> = Object.fromEntries(EXTENSIONS.map((e) => [e.id, e])) as Record<ExtensionId, ExtensionDef>;

/** Stored on/off choices: only ids the user changed; everything else uses defaultOn. */
export const ExtensionState = z.partialRecord(ExtensionId, z.boolean());
export type ExtensionState = z.infer<typeof ExtensionState>;

export function isExtensionOn(state: ExtensionState | undefined, id: ExtensionId): boolean {
  return state?.[id] ?? EXTENSION_BY_ID[id].defaultOn;
}
