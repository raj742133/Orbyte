// Which chat each project's Assistant has open, so other panes (Changes) can scope to it.
const open = new Map<string, string | null>();
const subs = new Set<() => void>();
export const getOpenChat = (projectId: string): string | null => open.get(projectId) ?? null;
export const subscribeOpenChat = (f: () => void): (() => void) => {
  subs.add(f);
  return () => subs.delete(f);
};
export function setOpenChat(projectId: string, taskId: string | null): void {
  if ((open.get(projectId) ?? null) === taskId) return;
  open.set(projectId, taskId);
  for (const s of subs) s();
}

/** Files a chat changed: its patches' paths and the files it edited directly (Claude Code runs). */
export function chatPaths(exp: { artifacts: { path: string; state: string }[]; events: { type: string; redactedPayloadJson: string }[] }): string[] {
  const out = new Set<string>();
  for (const a of exp.artifacts) if (a.state === 'applied') out.add(a.path);
  for (const e of exp.events) {
    if (e.type !== 'agent.direct-edit') continue;
    try {
      const p = JSON.parse(e.redactedPayloadJson) as { paths?: unknown };
      if (Array.isArray(p.paths)) for (const x of p.paths) if (typeof x === 'string') out.add(x);
    } catch {
      /* not JSON: skip */
    }
  }
  return [...out];
}
