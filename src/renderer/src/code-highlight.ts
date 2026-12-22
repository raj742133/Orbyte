// Syntax colours for code in chat replies. Monaco (already used by the editor) does the tokenizing and is loaded only
// when a reply has code in a known language. Returns plain token data that is rendered as React text, never HTML.
import { toTokens, type CodeToken } from './code-tokens';

const ALIAS: Record<string, string> = {
  bash: 'shell', sh: 'shell', zsh: 'shell', console: 'shell', shellscript: 'shell',
  ps1: 'powershell', pwsh: 'powershell', json: 'javascript', jsonc: 'javascript', json5: 'javascript',
  tsx: 'typescript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript', yml: 'yaml', toml: 'ini', 'c++': 'cpp', 'c#': 'csharp',
};
const PLAIN = new Set(['', 'text', 'txt', 'plain', 'plaintext', 'code', 'output', 'log']);
/** Longer blocks stay plain: colouring them would block the chat. */
const MAX_CHARS = 40_000;

export async function tokenizeCode(code: string, lang: string): Promise<CodeToken[] | null> {
  const want = lang.toLowerCase();
  if (PLAIN.has(want) || !code || code.length > MAX_CHARS) return null;
  const monaco = await import('./monaco');
  const known = monaco.languages.getLanguages();
  const id = ALIAS[want] ?? want;
  const found = known.find((l) => l.id === id) ?? known.find((l) => l.aliases?.some((a) => a.toLowerCase() === id) || l.extensions?.includes(`.${id}`));
  if (!found) return null;
  await monaco.editor.colorize('', found.id, {}); // languages load on first use; tokenize alone would answer with plain text
  return toTokens(code.split(/\r\n|\n|\r/), monaco.editor.tokenize(code, found.id));
}
