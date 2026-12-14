// Git Graph extension, pure part: assigns each commit (newest first) a lane and the lines that pass through its row.

export interface GraphRow {
  /** Lane of this commit's dot. */
  lane: number;
  /** Lanes active above the dot (coming in from newer rows). */
  above: (string | null)[];
  /** Lanes active below the dot (going out to parents). */
  below: (string | null)[];
}

/**
 * Lanes hold the hash each lane is waiting for. A commit takes the first lane waiting for it (or a free one); other
 * lanes waiting for the same commit merge into it. Its first parent continues in its lane, other parents take lanes.
 */
export function layoutGraph(commits: readonly { hash: string; parents: readonly string[] }[]): GraphRow[] {
  const lanes: (string | null)[] = [];
  const rows: GraphRow[] = [];
  for (const c of commits) {
    let lane = lanes.indexOf(c.hash);
    if (lane < 0) {
      lane = lanes.indexOf(null);
      if (lane < 0) lane = lanes.length;
      lanes[lane] = c.hash;
    }
    const above = [...lanes];
    for (let i = 0; i < lanes.length; i++) if (i !== lane && lanes[i] === c.hash) lanes[i] = null;
    const [first, ...rest] = c.parents;
    lanes[lane] = first ?? null;
    for (const p of rest) {
      if (lanes.includes(p)) continue;
      const free = lanes.indexOf(null);
      if (free >= 0) lanes[free] = p;
      else lanes.push(p);
    }
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
    rows.push({ lane, above, below: [...lanes] });
  }
  return rows;
}
