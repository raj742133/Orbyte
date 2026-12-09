// Per-step routing for missions (provider-routing design): frontend steps to Antigravity with the chosen model and effort,
// planning and everything else on Claude Code. Pure, no I/O. It reuses the chat router (agent/route.ts routeTurn) so a
// step and a chat turn with the same files land on the same agent. A step's prompt and paths are untrusted plan data;
// the result only chooses between providers the user connected and named in the plan.
import type { MissionNode, MissionRouting, NodeRoute } from '../../shared/schemas/mission';
import { DEFAULT_FRONTEND_PATTERNS, isPlanningPrompt, mentionedPaths, routeTurn, type RouteKind } from '../agent/route';

/** An owned path without an extension is a folder: it is matched as "something inside it". */
const asFile = (p: string) => {
  const n = p.split('\\').join('/').replace(/\/+$/, '');
  return /\.[A-Za-z0-9]{1,8}$/.test(n.slice(n.lastIndexOf('/') + 1)) ? n : `${n}/_`;
};
const shown = (p: string) => (p.endsWith('/_') ? `${p.slice(0, -2)}/` : p);

/**
 * Chooses the agent for one step.
 *  - a locked agent (the user's override) always wins;
 *  - routing off (or absent): the mission's own provider kind, with the plan's default model/effort when it is Claude Code;
 *  - by-area: owned paths plus files named in the prompt; all frontend -> Antigravity, planning/mixed/none -> Claude Code.
 */
export function routeNode(node: Pick<MissionNode, 'title' | 'prompt' | 'ownedPaths' | 'agent'>, routing: MissionRouting | undefined, missionKind: RouteKind = 'claude-code'): NodeRoute {
  const target = (kind: RouteKind) => {
    const t = kind === 'agent-cli' ? routing?.frontend : routing?.default;
    return { ...(t?.model ? { model: t.model } : {}), ...(t?.effort ? { effort: t.effort } : {}) };
  };
  if (node.agent?.locked) {
    const a = node.agent;
    return { kind: a.kind, ...(a.model ? { model: a.model } : {}), ...(a.effort ? { effort: a.effort } : {}), reason: 'chosen for this step', matched: [], source: 'locked' };
  }
  if (!routing || routing.mode === 'off') {
    return { kind: missionKind, ...(routing ? target(missionKind) : {}), reason: 'routing is off: the mission provider runs every step', matched: [], source: 'off' };
  }
  const text = `${node.title}\n${node.prompt}`;
  if (isPlanningPrompt(text)) return { kind: 'claude-code', ...target('claude-code'), reason: 'planning or architecture step', matched: [], source: 'by-area' };
  const files = [...new Set([...node.ownedPaths.map(asFile), ...mentionedPaths(node.prompt)])];
  const d = routeTurn(node.prompt, files, [], routing.patterns ?? DEFAULT_FRONTEND_PATTERNS);
  const matched = d.matched.map(shown);
  const reason = d.reason.replace(/[^\s()]+\/_\b/g, (m) => shown(m));
  return { kind: d.kind, ...target(d.kind), reason, matched, source: 'by-area' };
}

/** Routes for every step of a plan. */
export function routePlan(nodes: ReadonlyArray<Pick<MissionNode, 'id' | 'title' | 'prompt' | 'ownedPaths' | 'agent'>>, routing: MissionRouting | undefined, missionKind: RouteKind = 'claude-code'): Record<string, NodeRoute> {
  return Object.fromEntries(nodes.map((n) => [n.id, routeNode(n, routing, missionKind)]));
}
