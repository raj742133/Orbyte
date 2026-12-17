// Plain-words commands for the command bar (Alt+Space): "open docs-site", "new chat in api", "send fix the tests to
// mobile-app", "go to board", "switch to agent", "design orbyte". Pure and local: no model, no network. The bar shows the
// parsed plan and acts only on Enter; "send" only types into the prompt, it never sends.
export type Intent =
  | { kind: 'project'; projectId: string; label: string }
  | { kind: 'new-chat'; projectId: string; label: string }
  | { kind: 'type'; projectId: string; label: string; text: string }
  | { kind: 'panel'; panel: string }
  | { kind: 'layout'; layout: 'ide' | 'chat' }
  | { kind: 'design'; design: string }
  | { kind: 'todo'; projectId: string; label: string; text: string }
  | { kind: 'run'; projectId: string; label: string; command: string }
  /** One new item in the Notion database linked to the project (Notes > Notion); `date` set = a planner item for that day. */
  | { kind: 'notion'; projectId: string; label: string; text: string; date: string | null }
  /** Start an agent run with this prompt in the project's open chat (or a new one). Sent only after a yes. */
  | { kind: 'task'; projectId: string; label: string; text: string }
  /** Approve or reject the oldest change waiting for approval in the project. */
  | { kind: 'decide'; projectId: string; label: string; decision: 'approve' | 'reject' }
  /** Read the last agent answer of the open chat aloud (Windows' own on-device voices). */
  | { kind: 'summary'; projectId: string; label: string };

/**
 * Plans that change something outside the command bar (type into a prompt, write a file, run a command, write to
 * Notion). The bar shows these with Yes / No and runs them only after a yes; everything else (switching views, layouts,
 * projects) runs on Enter.
 */
export const SIDE_EFFECT_KINDS: ReadonlySet<Intent['kind']> = new Set(['type', 'todo', 'run', 'notion', 'task', 'decide']);
export const needsConfirm = (i: Intent): boolean => SIDE_EFFECT_KINDS.has(i.kind);

export interface IntentProject {
  id: string;
  label: string;
}

export const PANELS = ['Explorer', 'Source Control', 'Editor', 'Assistant', 'Terminal', 'Changes', 'Skills', 'Extensions', 'Notes', 'Board', 'Browser', 'Missions', 'Help', 'Code'] as const;
/** The shell area each panel name opens. */
export const PANEL_AREA: Record<(typeof PANELS)[number], string> = {
  Explorer: 'explorer', 'Source Control': 'scm', Editor: 'editor', Assistant: 'assistant', Terminal: 'terminal', Changes: 'session',
  Skills: 'skills', Extensions: 'extensions', Notes: 'notes', Board: 'draw', Browser: 'browser', Missions: 'missions', Help: 'help', Code: 'editor',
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

/** Today's date on this computer as YYYY-MM-DD (what Notion's date column holds for a planner item). */
export const localDate = (d: Date = new Date()): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// "add <x> to (my) Notion (planner) (for today)", "add to my Notion planner for today: <x>", "note in Notion: <x>".
// Checked before the to-do patterns, so "add task <x> to Notion" goes to Notion, not TODO.md.
const NOTION_WHERE = String.raw`(?:to|in|into|on)\s+(?:my\s+|the\s+)?notion(?:\s+(?<list>planner|database|list|to-?dos?|tasks?))?(?<today>\s+(?:for\s+)?today)?`;
const NOTION_PATTERNS = [
  new RegExp(String.raw`^(?:add|put|save)\s+(?:this\s+)?${NOTION_WHERE}\s*[:,–-]\s*(?<text>.+)$`, 'i'),
  new RegExp(String.raw`^(?:add|put|save)\s+(?:(?:a|an)\s+)?(?:(?:to-?do|task|item|note)\s*:?\s+)?(?<text>.+?)\s+${NOTION_WHERE}$`, 'i'),
  new RegExp(String.raw`^(?:note|jot(?:\s+down)?)\s+(?:in|to|into)\s+(?:my\s+)?notion\s*[:,–-]?\s*(?<text>.+)$`, 'i'),
];

export function parseNotion(input: string, current: IntentProject | null, today: string = localDate()): Extract<Intent, { kind: 'notion' }> | null {
  if (!current) return null;
  const s = input.trim().replace(/[.!?]+$/, '');
  for (const re of NOTION_PATTERNS) {
    const g = re.exec(s)?.groups;
    if (!g) continue;
    const text = (g['text'] ?? '').trim().replace(/^[“"']|[”"']$/g, '').trim().slice(0, 300);
    if (!text || /[\r\n]/.test(text)) return null;
    const planner = !!g['today'] || /^planner$/i.test(g['list'] ?? '');
    return { kind: 'notion', projectId: current.id, label: current.label, text, date: planner ? today : null };
  }
  return null;
}

export function parseIntent(input: string, projects: readonly IntentProject[], current: IntentProject | null, designs: readonly string[], today?: string): Intent | null {
  const s = input.trim();
  if (!s) return null;
  let m: RegExpMatchArray | null;
  if (/^(?:help|\?|guide|docs|shortcuts|keyboard shortcuts)$/i.test(s)) return { kind: 'panel', panel: 'Help' };
  if (/\bnotion\b/i.test(s)) {
    const n = parseNotion(s, current, today);
    if (n) return n;
  }
  const bare = s.replace(/[.!]+$/, '');
  if ((m = bare.match(/^(?:start (?:a )?task(?: to)?|ask (?:the )?(?:agent|claude|antigravity) to|tell (?:the )?(?:agent|claude|antigravity) to|have (?:the )?agent)\s+(.+)$/i)) && current) {
    const text = m[1]!.trim().slice(0, 4000);
    if (text) return { kind: 'task', projectId: current.id, label: current.label, text };
  }
  if ((m = bare.match(/^(approve|accept|reject|decline)\s+(?:the\s+|this\s+|that\s+)?(?:patch|change|changes|diff|edit|edits)$/i)) && current) {
    return { kind: 'decide', projectId: current.id, label: current.label, decision: /^(approve|accept)$/i.test(m[1]!) ? 'approve' : 'reject' };
  }
  if (/^(?:read (?:me )?(?:back )?(?:the )?(?:summary|answer|last answer|reply)|what did (?:the )?(?:agent|claude|antigravity) (?:do|say)|summari[sz]e(?: (?:that|it|the (?:run|chat)))?)$/i.test(bare) && current) {
    return { kind: 'summary', projectId: current.id, label: current.label };
  }
  if ((m = s.match(/^(?:send|type|ask)\s+(.+?)\s+to\s+(.+)$/i))) {
    const p = matchProject(m[2]!, projects);
    if (p) return { kind: 'type', projectId: p.id, label: p.label, text: m[1]! };
  }
  if ((m = s.match(/^(?:send|type|ask)\s+(.+)$/i)) && current) return { kind: 'type', projectId: current.id, label: current.label, text: m[1]! };
  // The speech model writes "to-do" as "to do" and turns the natural "add X to my to-dos" into "to-do's" / "to-do." etc.
  const sp = s.replace(/[.!]+$/, '');
  if (
    (m =
      sp.match(/^(?:add|new|create)\s+(?:a\s+)?(?:to[-\s]?do|task)(?:\s*:\s*|\s+)(.+)$/i) ??
      sp.match(/^(?:add|put)\s+(.+?)\s+(?:to|on|in)\s+(?:my|the)\s+(?:to[-\s]?do(?:'?s)?|tasks?)(?:\s+list)?$/i) ??
      sp.match(/^remind me to\s+(.+)$/i)) &&
    current
  ) {
    const text = m[1]!.trim().replace(/[.!]+$/, '').slice(0, 300);
    if (text) return { kind: 'todo', projectId: current.id, label: current.label, text };
  }
  if ((m = s.match(/^run\s+(?:the\s+command\s+)?(.+)$/i)) && current && !/[\r\n]/.test(m[1]!)) {
    const command = m[1]!.trim().replace(/^[`"“](.*)[`"”]$/, '$1').slice(0, 300);
    if (command) return { kind: 'run', projectId: current.id, label: current.label, command };
  }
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
    case 'todo': return `Add “${i.text}” to the to-dos in ${i.label} (writes TODO.md)`;
    case 'run': return `Run “${i.command}” in a terminal in ${i.label}`;
    case 'notion': return describeNotion(i);
    case 'task': return `Send “${i.text}” to the agent in ${i.label} (starts a run)`;
    case 'decide': return `${i.decision === 'approve' ? 'Approve' : 'Reject'} the oldest change waiting in ${i.label}`;
    case 'summary': return `Read the last agent answer in ${i.label} aloud`;
  }
}

/** The Yes/No plan for a Notion write, naming the exact database (when known) and the text. */
export function describeNotion(i: Extract<Intent, { kind: 'notion' }>, databaseTitle?: string): string {
  const where = databaseTitle ? `the Notion database “${databaseTitle}”` : `the Notion database linked to ${i.label}`;
  return `Add “${i.text}” as a new item in ${where}${i.date ? `, dated today (${i.date})` : ''}`;
}

/** Pure: the reference Drift-style editors type into the prompt for a selection. */
export const lineRef = (path: string, start: number, end: number): string => `@${path.replace(/\\/g, '/')}${start > 0 ? `#L${start}${end > start ? `-${end}` : ''}` : ''}`;
