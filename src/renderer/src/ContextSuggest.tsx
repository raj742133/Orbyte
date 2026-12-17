// The chips under the composer: files that look relevant to what is being typed. Click one to add it as @path.
import { useEffect, useRef, useState } from 'react';
import { useApi } from './project-api';
import { keywords, rankContext, type Suggestion } from './context-picker';
import { Icon } from './icons';

const WAIT_MS = 600;

export function ContextSuggest({ prompt, onAdd, enabled }: { prompt: string; onAdd: (path: string) => void; enabled: boolean }) {
  const api = useApi();
  const [list, setList] = useState<Suggestion[]>([]);
  const [hidden, setHidden] = useState<string[]>([]);
  const files = useRef<{ at: number; files: string[]; changed: string[] } | null>(null);
  useEffect(() => {
    const words = keywords(prompt);
    if (!enabled || prompt.trim().length < 12 || words.length === 0) {
      setList([]);
      return;
    }
    let live = true;
    const t = setTimeout(async () => {
      if (!files.current || Date.now() - files.current.at > 30_000) {
        const [f, g] = await Promise.all([api.workspace.files().catch(() => null), api.git.status().catch(() => null)]);
        files.current = { at: Date.now(), files: f && f.ok ? f.data.files : [], changed: g && g.ok ? g.data.files.map((x) => x.path) : [] };
      }
      const hits: { path: string; word: string }[] = [];
      for (const w of words.filter((x) => x.length >= 5).slice(0, 2)) {
        const r = await api.workspace.search({ query: w }).catch(() => null);
        if (r && r.ok) for (const m of r.data.matches.slice(0, 40)) if (!hits.some((h) => h.path === m.path)) hits.push({ path: m.path, word: w });
      }
      if (live) setList(rankContext(prompt, { ...files.current, hits }));
    }, WAIT_MS);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [prompt, enabled, api]);
  const shown = list.filter((s) => !hidden.includes(s.path) && !prompt.includes(`@${s.path}`));
  if (shown.length === 0) return null;
  return (
    <div className="ctx-suggest" role="group" aria-label="Suggested context">
      <span className="muted small">Add context:</span>
      {shown.map((s) => (
        <button key={s.path} type="button" className="ctx-chip" title={`${s.path}: ${s.why}`} onClick={() => onAdd(s.path)}>
          <Icon name="plus" /> {s.path.split('/').pop()}
        </button>
      ))}
      <button type="button" className="icon-btn ghost" aria-label="Hide suggestions" title="Hide these suggestions" onClick={() => setHidden((h) => [...h, ...shown.map((s) => s.path)])}>
        <Icon name="x" />
      </button>
    </div>
  );
}
