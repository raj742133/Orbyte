// Prettier extension: Format Document and format on save, with Prettier's browser build (prettier/standalone and its
// parser plugins, loaded on first use). Nothing from the project runs: the config is read as data from .prettierrc,
// .prettierrc.json or package.json "prettier"; JS configs (prettier.config.js) are not executed and are ignored.
import * as monaco from './monaco';
import { extOn } from './extensions-state';
import { parsePrettierConfig, parserFor } from './prettier-config';
export { parserFor } from './prettier-config';

type Reader = (rel: string) => Promise<string | null>;
let reader: Reader | null = null;
/** The focused editor's project sets how to read a workspace file (for the config). */
export function setPrettierReader(fn: Reader | null): void {
  reader = fn;
}
async function configFor(): Promise<Record<string, unknown>> {
  if (!reader) return {};
  for (const name of ['.prettierrc', '.prettierrc.json', '.prettierrc.yaml', '.prettierrc.yml']) {
    const t = await reader(name).catch(() => null);
    if (t !== null) return parsePrettierConfig(t);
  }
  const pkg = await reader('package.json').catch(() => null);
  return pkg ? parsePrettierConfig(pkg, true) : {};
}

let loaded: Promise<{ format: (src: string, opts: Record<string, unknown>) => Promise<string>; plugins: unknown[] }> | null = null;
function load() {
  loaded ??= Promise.all([
    import('prettier/standalone'),
    import('prettier/plugins/babel'),
    import('prettier/plugins/estree'),
    import('prettier/plugins/typescript'),
    import('prettier/plugins/postcss'),
    import('prettier/plugins/html'),
    import('prettier/plugins/markdown'),
    import('prettier/plugins/yaml'),
    import('prettier/plugins/graphql'),
  ]).then(([standalone, ...plugins]) => ({ format: standalone.format as never, plugins }));
  return loaded;
}

/** Formats `text` as the file at `path`; null when the file type is not supported or Prettier reports a syntax error. */
export async function formatWithPrettier(path: string, text: string): Promise<{ text: string } | { error: string } | null> {
  const parser = parserFor(path);
  if (!parser) return null;
  const { format, plugins } = await load();
  try {
    return { text: await format(text, { ...(await configFor()), parser, plugins, filepath: path }) };
  } catch (e) {
    return { error: (e instanceof Error ? e.message : String(e)).split('\n')[0]!.slice(0, 300) };
  }
}

let registered = false;
/** Format Document (Shift+Alt+F / right-click) for every language Prettier handles, while the extension is on. */
export function registerPrettier(m: typeof monaco = monaco): void {
  if (registered) return;
  registered = true;
  for (const lang of ['javascript', 'typescript', 'css', 'scss', 'less', 'html', 'json', 'yaml', 'markdown', 'graphql']) {
    m.languages.registerDocumentFormattingEditProvider(lang, {
      displayName: 'Prettier',
      async provideDocumentFormattingEdits(model) {
        if (!extOn('prettier')) return [];
        const path = decodeURIComponent(model.uri.path).replace(/^\//, '');
        const r = await formatWithPrettier(path, model.getValue());
        if (!r || 'error' in r || r.text === model.getValue()) return [];
        return [{ range: model.getFullModelRange(), text: r.text }];
      },
    });
  }
}
