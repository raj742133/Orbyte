// Token data for code in chat replies: Monaco's marks turned into text runs. Pure so it can be unit tested.
export type CodeToken = { text: string; kind: '' | 'comment' | 'keyword' | 'string' | 'number' | 'type' };

export const tokenKind = (type: string): CodeToken['kind'] => {
  const t = type.split('.')[0]!;
  if (t === 'comment') return 'comment';
  if (t === 'keyword' || t === 'tag' || t === 'metatag') return 'keyword';
  if (t === 'string' || t === 'regexp' || t === 'attribute' && type.includes('value')) return 'string';
  if (t === 'number') return 'number';
  if (t === 'type' || t === 'attribute' || t === 'predefined') return 'type';
  return '';
};

/** Splits lines at the token offsets and joins neighbours of the same kind. */
export function toTokens(lines: readonly string[], marks: readonly (readonly { offset: number; type: string }[])[]): CodeToken[] {
  const out: CodeToken[] = [];
  const push = (text: string, kind: CodeToken['kind']) => {
    if (!text) return;
    const last = out[out.length - 1];
    if (last && last.kind === kind) last.text += text;
    else out.push({ text, kind });
  };
  lines.forEach((line, i) => {
    const m = marks[i] ?? [];
    if (!m.length) push(line, '');
    else m.forEach((t, j) => push(line.slice(j ? t.offset : 0, m[j + 1]?.offset ?? line.length), tokenKind(t.type)));
    if (i < lines.length - 1) push('\n', out[out.length - 1]?.kind ?? '');
  });
  return out;
}
