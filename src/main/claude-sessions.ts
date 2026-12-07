// Claude Code sessions for a folder, including ones started outside Orbyte (Drift parity). Claude Code keeps each
// session as ~/.claude/projects/<folder with every non-alphanumeric character as "-">/<session id>.jsonl. We read only a
// bounded head and tail of each file for a title; nothing is uploaded or changed. Headless runs (claude -p, which is how
// Orbyte's own chats run) are left out. Titles are untrusted text, shown as plain text.
import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

export type ClaudeSession = { id: string; title: string; updatedAt: number };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEAD = 256 * 1024;
const TAIL = 64 * 1024;
const MAX = 60;

export const encodeProjectDir = (root: string): string => root.replace(/[^A-Za-z0-9]/g, '-');

async function slice(file: string, size: number, from: 'head' | 'tail'): Promise<string> {
  const fh = await open(file, 'r');
  try {
    const { size: total } = await fh.stat();
    const len = Math.min(size, total);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, from === 'head' ? 0 : total - len);
    return buf.toString('utf8');
  } finally {
    await fh.close();
  }
}

/** Title and whether it was a headless run, from the JSON lines of a transcript's head and tail. */
export function describeTranscript(head: string, tail: string): { title: string | null; headless: boolean } {
  let title: string | null = null;
  let first: string | null = null;
  let headless = false;
  const scan = (text: string, isTail: boolean) => {
    for (const line of text.split('\n')) {
      if (!line.startsWith('{')) continue;
      let j: { type?: unknown; customTitle?: unknown; summary?: unknown; entrypoint?: unknown; message?: { content?: unknown } };
      try {
        j = JSON.parse(line) as typeof j;
      } catch {
        continue; // a line cut by the head/tail window
      }
      if (j.type === 'custom-title' && typeof j.customTitle === 'string') title = j.customTitle;
      else if (j.type === 'summary' && typeof j.summary === 'string' && !title) title = j.summary;
      else if (!isTail && j.type === 'user' && first === null) {
        if (typeof j.entrypoint === 'string' && /^sdk/i.test(j.entrypoint)) headless = true;
        const c = j.message?.content;
        const text = typeof c === 'string' ? c : Array.isArray(c) ? (c.find((p: { type?: unknown; text?: unknown }) => p?.type === 'text' && typeof p.text === 'string') as { text?: string } | undefined)?.text : undefined;
        if (text && !text.trimStart().startsWith('<')) first = text;
      }
    }
  };
  scan(head, false);
  scan(tail, true);
  const t = (title ?? first ?? '').replace(/\s+/g, ' ').trim();
  return { title: t ? t.slice(0, 100) : null, headless };
}

export async function listClaudeSessions(claudeHome: string, root: string): Promise<ClaudeSession[]> {
  const dir = join(claudeHome, 'projects', encodeProjectDir(root));
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith('.jsonl') && UUID.test(n.slice(0, -6)));
  } catch {
    return [];
  }
  const stats = await Promise.all(names.map(async (n) => ({ n, st: await stat(join(dir, n)).catch(() => null) })));
  const recent = stats.filter((x) => x.st?.isFile()).sort((a, b) => b.st!.mtimeMs - a.st!.mtimeMs).slice(0, MAX);
  const out: ClaudeSession[] = [];
  for (const { n, st } of recent) {
    const file = join(dir, n);
    try {
      const d = describeTranscript(await slice(file, HEAD, 'head'), st!.size > HEAD ? await slice(file, TAIL, 'tail') : '');
      if (d.headless) continue;
      out.push({ id: n.slice(0, -6), title: d.title ?? 'Untitled session', updatedAt: Math.round(st!.mtimeMs) });
    } catch {
      /* unreadable: skip */
    }
  }
  return out;
}
