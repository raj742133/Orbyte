// Mission templates: saved multi-step recipes that fill the mission plan box. A template is plain plan JSON with
// {{name}} placeholders; filling it only produces text for the user to review. Nothing here starts a mission.
// Built-in templates ship with the app; the user's own are kept in this window's localStorage.

export interface TemplateParam {
  key: string;
  label: string;
  value: string;
}
export interface MissionTemplate {
  id: string;
  name: string;
  /** Plan JSON text with {{key}} placeholders. */
  plan: string;
  params: TemplateParam[];
  builtIn?: boolean;
}

const plan = (title: string, nodes: object[]) => JSON.stringify({ title, nodes }, null, 2);

export const BUILT_IN: MissionTemplate[] = [
  {
    id: 'upgrade-dep',
    name: 'Upgrade a dependency',
    builtIn: true,
    params: [{ key: 'package', label: 'Package', value: 'react' }],
    plan: plan('Upgrade {{package}}', [
      { id: 'upgrade', title: 'Upgrade {{package}}', prompt: 'Upgrade the {{package}} dependency to its latest stable version. Read its changelog for breaking changes and update package.json and the lockfile. Do not change unrelated dependencies.', ownedPaths: ['package.json', 'package-lock.json'] },
      { id: 'fix-usages', title: 'Fix code for the new version', prompt: 'Update the code that uses {{package}} for any breaking changes in the new version, then make sure the typecheck and tests pass.', dependsOn: ['upgrade'], ownedPaths: ['src'] },
    ]),
  },
  {
    id: 'add-tests',
    name: 'Add tests for a folder',
    builtIn: true,
    params: [{ key: 'folder', label: 'Folder', value: 'src/utils' }],
    plan: plan('Tests for {{folder}}', [
      { id: 'tests', title: 'Write tests for {{folder}}', prompt: 'Add unit tests for the code in {{folder}} using the test framework this project already uses. Cover normal cases and edge cases. Do not change the code under test; list any bugs you find instead.', ownedPaths: ['tests', '{{folder}}'] },
    ]),
  },
  {
    id: 'fix-lint',
    name: 'Fix all lint errors',
    builtIn: true,
    params: [],
    plan: plan('Fix lint errors', [
      { id: 'lint', title: 'Fix lint errors', prompt: "Run the project's lint script, fix every error it reports without changing behaviour, and run it again until it is clean. Do not turn rules off.", ownedPaths: ['src'] },
    ]),
  },
  {
    id: 'docs',
    name: 'Refresh the README',
    builtIn: true,
    params: [],
    plan: plan('Refresh the README', [
      { id: 'docs', title: 'Update README.md', prompt: 'Bring README.md up to date with the code: install steps, scripts, features and configuration. Keep it short and accurate; do not invent features.', ownedPaths: ['README.md'] },
    ]),
  },
  {
    id: 'a11y',
    name: 'Accessibility pass on a folder',
    builtIn: true,
    params: [{ key: 'folder', label: 'Folder', value: 'src/components' }],
    plan: plan('Accessibility pass on {{folder}}', [
      { id: 'a11y', title: 'Fix accessibility issues in {{folder}}', prompt: 'Review the UI components in {{folder}} for accessibility: labels, roles, keyboard access, focus order and contrast. Fix what you find without changing the design.', ownedPaths: ['{{folder}}'] },
    ]),
  },
];

/** Replaces {{key}} with each value, escaped for a JSON string. Unknown placeholders stay as they are. */
export function fillTemplate(planText: string, params: TemplateParam[]): string {
  let out = planText;
  for (const p of params) out = out.split(`{{${p.key}}}`).join(JSON.stringify(p.value).slice(1, -1));
  return out;
}

const KEY = 'orbyte:mission-templates';

export function loadSaved(): MissionTemplate[] {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '[]') as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter((t): t is MissionTemplate => !!t && typeof t.id === 'string' && typeof t.name === 'string' && typeof t.plan === 'string').map((t) => ({ ...t, params: [], builtIn: false }));
  } catch {
    return [];
  }
}

export function saveTemplate(name: string, planText: string): MissionTemplate[] {
  const list = loadSaved().filter((t) => t.name !== name);
  list.push({ id: `user-${Date.now().toString(36)}`, name: name.slice(0, 80), plan: planText, params: [] });
  try {
    localStorage.setItem(KEY, JSON.stringify(list.slice(-50)));
  } catch {
    /* storage full: the template stays for this session only */
  }
  return list;
}

export function deleteTemplate(id: string): MissionTemplate[] {
  const list = loadSaved().filter((t) => t.id !== id);
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    /* ignore */
  }
  return list;
}
