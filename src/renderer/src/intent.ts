// Plain-words commands for the command bar (Alt+Space): "open docs-site", "new chat in api", "send fix the tests to
// mobile-app", "go to board", "switch to agent", "design orbyte". Pure and local: no model, no network. The bar shows the
// parsed plan and acts only on Enter; "send" only types into the prompt, it never sends.
export type Intent =
  | { kind: 'project'; projectId: string; label: string }
  | { kind: 'new-chat'; projectId: string; label: string }
  | { kind: 'type'; projectId: string; label: string; text: string }
  | { kind: 'panel'; panel: string }
  | { kind: 'layout'; layout: 'ide' | 'chat' }
  | { kind: 'design'; design: string };

export interface IntentProject {
  id: string;
  label: string;
}

export const PANELS = ['Explorer', 'Source Control', 'Editor', 'Assistant', 'Terminal', 'Changes', 'Skills', 'Notes', 'Board', 'Browser', 'Missions', 'Help', 'Code'] as const;
/** The shell area each panel name opens. */
export const PANEL_AREA: Record<(typeof PANELS)[number], string> = {
  Explorer: 'explorer', 'Source Control': 'scm', Editor: 'editor', Assistant: 'assistant', Terminal: 'terminal', Changes: 'session',
  Skills: 'skills', Notes: 'notes', Board: 'draw', Browser: 'browser', Missions: 'missions', Help: 'help', Code: 'editor',
};

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Best project for a phrase: exact, then prefix, then contains. Null when nothing or more than one equally good. */
export function matchProject(phrase: string, projects: readonly IntentProject[]): IntentProject | null {
  const q = norm(phrase);
  if (!q) return null;
  for (const test of [(l: string) => l === q, (l: string) => l.startsWith(q), (l: string) => l.includes(q)]) {
    const hits = projects.filter((p) => test(norm(p.label)));
    if (hits.length === 1) return hits[0]!;
    if (hits.length > 1) return null;
  }
  return null;
}

export function parseIntent(input: string, projects: readonly IntentProject[], current: IntentProject | null, designs: readonly string[]): Intent | null {
  const s = input.trim();
  if (!s) return null;
  let m: RegExpMatchArray | null;
  if (/^(?:help|\?|guide|docs|shortcuts|keyboard shortcuts)$/i.test(s)) return { kind: 'panel', panel: 'Help' };
  if ((m = s.match(/^(?:send|type|ask)\s+(.+?)\s+to\s+(.+)$/i))) {
    const p = matchProject(m[2]!, projects);
    if (p) return { kind: 'type', projectId: p.id, label: p.label, text: m[1]! };
  }
  if ((m = s.match(/^(?:send|type|ask)\s+(.+)$/i)) && current) return { kind: 'type', projectId: current.id, label: current.label, text: m[1]! };
  if ((m = s.match(/^new\s+(?:chat|session|conversation)(?:\s+(?:in|for)\s+(.+))?$/i))) {
    const p = m[1] ? matchProject(m[1], projects) : current;
    return p ? { kind: 'new-chat', projectId: p.id, label: p.label } : null;
  }
  if ((m = s.match(/^(?:switch to|use)\s+(ide|chat|agent)(?:\s+layout)?$/i))) return { kind: 'layout', layout: m[1]!.toLowerCase() === 'ide' ? 'ide' : 'chat' };
  if ((m = s.match(/^(?:design|theme|style)\s+(\w+)$/i))) {
    const d = m[1]!.toLowerCase();
    if (designs.includes(d)) return { kind: 'design', design: d };
  }
  if ((m = s.match(/^(?:go to|show|open)\s+(?:the\s+)?(\w+(?:\s+control)?)(?:\s+(?:panel|tab|view))?$/i))) {
    const w = m[1]!.toLowerCase();
    const panel = PANELS.find(
      (x) => x.toLowerCase() === w || (x === 'Changes' && /^(session|diffs?)$/.test(w)) || (x === 'Source Control' && /^(git|scm|source)$/.test(w)) || (x === 'Missions' && w === 'mission') || (x === 'Board' && /^(draw|drawing|whiteboard|boards)$/.test(w)),
    );
    if (panel) return { kind: 'panel', panel };
  }
  if ((m = s.match(/^(?:open|go to|switch to)\s+(.+)$/i))) {
    const p = matchProject(m[1]!, projects);
    if (p) return { kind: 'project', projectId: p.id, label: p.label };
  }
  return null;
}

export function describeIntent(i: Intent): string {
  switch (i.kind) {
    case 'project': return `Switch to ${i.label}`;
    case 'new-chat': return `Start a new chat in ${i.label}`;
    case 'type': return `Type “${i.text}” into a new chat in ${i.label} (not sent)`;
    case 'panel': return `Show ${i.panel}`;
    case 'layout': return `Switch to the ${i.layout === 'ide' ? 'IDE' : 'Agent'} layout`;
    case 'design': return `Use the ${i.design} design`;
  }
}

/** Pure: the reference Drift-style editors type into the prompt for a selection. */
export const lineRef = (path: string, start: number, end: number): string => `@${path.replace(/\\/g, '/')}${start > 0 ? `#L${start}${end > start ? `-${end}` : ''}` : ''}`;
