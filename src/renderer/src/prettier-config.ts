// Prettier extension, pure part: file type to parser, and options read from a config file's text.
export type Parser = 'babel' | 'typescript' | 'css' | 'scss' | 'less' | 'html' | 'json' | 'yaml' | 'markdown' | 'graphql';
const PARSER_BY_EXT: Record<string, Parser> = {
  js: 'babel', jsx: 'babel', mjs: 'babel', cjs: 'babel',
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  css: 'css', scss: 'scss', less: 'less', html: 'html', htm: 'html',
  json: 'json', jsonc: 'json', yml: 'yaml', yaml: 'yaml', md: 'markdown', markdown: 'markdown', graphql: 'graphql', gql: 'graphql',
};
export function parserFor(path: string): Parser | null {
  return PARSER_BY_EXT[path.split('.').pop()?.toLowerCase() ?? ''] ?? null;
}

const ALLOWED_OPTIONS = new Set(['printWidth', 'tabWidth', 'useTabs', 'semi', 'singleQuote', 'quoteProps', 'jsxSingleQuote', 'trailingComma', 'bracketSpacing', 'bracketSameLine', 'arrowParens', 'proseWrap', 'htmlWhitespaceSensitivity', 'endOfLine', 'singleAttributePerLine', 'objectWrap', 'experimentalTernaries']);

/** Prettier options from a config file's text (JSON, or simple `key: value` YAML). Unknown keys are dropped. Pure. */
export function parsePrettierConfig(text: string, fromPackageJson = false): Record<string, unknown> {
  let raw: unknown = null;
  try {
    raw = JSON.parse(text);
    if (fromPackageJson) raw = (raw as { prettier?: unknown } | null)?.prettier ?? null;
  } catch {
    if (fromPackageJson) return {};
    const obj: Record<string, unknown> = {};
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*([A-Za-z]+)\s*:\s*(.+?)\s*$/.exec(line);
      if (!m) continue;
      const v = m[2]!.replace(/^['"]|['"]$/g, '');
      obj[m[1]!] = v === 'true' ? true : v === 'false' ? false : /^\d+$/.test(v) ? Number(v) : v;
    }
    raw = obj;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) if (ALLOWED_OPTIONS.has(k) && (typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string')) out[k] = v;
  return out;
}

