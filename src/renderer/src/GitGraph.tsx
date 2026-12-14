// Git Graph extension: commits across all branches as a lane graph with branch/tag labels. Clicking a commit shows
// its files and patch (git show). Read-only.
import { useEffect, useMemo, useState } from 'react';
import type { GitGraphCommit } from '../../shared/schemas/workspace';
import { layoutGraph } from './git-graph-layout';
import { useApi } from './project-api';

const ROW = 26;
const LANE = 14;
const COLORS = ['#4f7cff', '#e5534b', '#2da44e', '#bf8700', '#a371f7', '#1f9eb3', '#db61a2', '#768390'];

export function GitGraph({ onShow }: { onShow: (hash: string) => void }) {
  const api = useApi();
  const [commits, setCommits] = useState<GitGraphCommit[] | null>(null);
  useEffect(() => {
    void api.git.graph({ limit: 300 }).then((r) => setCommits(r.ok ? r.data.commits : []));
  }, [api]);
  const rows = useMemo(() => (commits ? layoutGraph(commits) : []), [commits]);
  if (!commits) return <p className="muted small">Loading the graph…</p>;
  if (!commits.length) return <p className="muted small">No commits.</p>;
  const width = (Math.max(1, ...rows.map((r) => Math.max(r.above.length, r.below.length, r.lane + 1))) + 0.5) * LANE;
  const x = (lane: number) => LANE / 2 + lane * LANE;
  return (
    <ul className="git-graph" aria-label="Git graph" data-testid="git-graph">
      {commits.map((c, i) => {
        const row = rows[i]!;
        const hashLane = (list: (string | null)[], h: string | null) => list.indexOf(h);
        return (
          <li key={c.hash}>
            <button type="button" className="git-graph-row" title={`${c.short} · ${c.author} · ${c.date}`} onClick={() => onShow(c.hash)}>
              <svg width={width} height={ROW} aria-hidden="true" className="git-graph-svg">
                {row.above.map((h, l) =>
                  h === null ? null : <line key={`a${l}`} x1={x(l)} y1={0} x2={x(h === c.hash ? row.lane : l)} y2={ROW / 2} stroke={COLORS[l % COLORS.length]} strokeWidth={2} />,
                )}
                {row.below.map((h, l) => {
                  if (h === null) return null;
                  const from = c.parents.includes(h) && hashLane(row.above, h) !== l ? row.lane : l;
                  return <line key={`b${l}`} x1={x(from)} y1={ROW / 2} x2={x(l)} y2={ROW} stroke={COLORS[l % COLORS.length]} strokeWidth={2} />;
                })}
                <circle cx={x(row.lane)} cy={ROW / 2} r={4.5} fill={COLORS[row.lane % COLORS.length]} stroke="var(--bg)" strokeWidth={1.5} />
              </svg>
              <span className="git-graph-text">
                {c.refs.map((r) => (
                  <span key={r} className={`git-ref${r.startsWith('tag: ') ? ' tag' : r.startsWith('HEAD') ? ' head' : ''}`}>
                    {r.replace(/^tag: /, '')}
                  </span>
                ))}
                <span className="git-graph-subject">{c.subject}</span>
              </span>
              <span className="git-graph-meta">{c.author.split(' ')[0]}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
