// Mission Control (Phase 9 pilot): one agent at a time, each step in its own git worktree. The user writes a plan,
// checks it, starts it, then reviews each finished step's diff and chooses to merge it (uncommitted) or discard it.
// All privileged work and every confirmation happen in the main process; this panel only shows state.
import { Button } from '@astryxdesign/core/Button';
import { useCallback, useEffect, useState } from 'react';
import { useApi } from './project-api';
import { Icon } from './icons';
import type { MissionStatus, WorktreeInfo } from '../../shared/schemas/mission';
import type { TaskRun } from '../../shared/schemas/domain';
import type { PatchArtifact } from '../../shared/schemas/agent';

const SAMPLE = JSON.stringify({ title: 'Example mission', nodes: [{ id: 'docs', title: 'Update the docs', prompt: 'Improve README.md wording.', ownedPaths: ['README.md'] }] }, null, 2);

export function MissionPanel() {
  const api = useApi();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState(SAMPLE);
  const [providerId, setProviderId] = useState<string | null>(null);
  const [missions, setMissions] = useState<MissionStatus[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [diff, setDiff] = useState<{ key: string; patch: string; truncated: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<{ taskId: string; patch: PatchArtifact }[]>([]);
  const [trees, setTrees] = useState<WorktreeInfo[]>([]);
  const [tasks, setTasks] = useState<TaskRun[]>([]);
  const [treeName, setTreeName] = useState('');

  const refresh = useCallback(async () => {
    const r = await api.missions.list();
    if (r.ok) setMissions(r.data);
    const p = await api.approvals.pending();
    if (p.ok) setPending(p.data);
    const w = await api.missions.worktrees();
    if (w.ok) setTrees(w.data);
    const t = await api.tasks.list();
    if (t.ok) setTasks(t.data.slice(0, 10));
  }, [api]);

  const owner = (taskId: string) => {
    for (const m of missions) for (const [id, n] of Object.entries(m.nodes)) if (n.taskId === taskId) return `${m.missionId} / ${id}`;
    return null;
  };
  const decide = async (item: { taskId: string; patch: PatchArtifact }, decision: 'approve' | 'reject') => {
    const r = await api.approvals.decide({ taskId: item.taskId, patchId: item.patch.id, decision });
    if (!r.ok) setNote(r.message);
    void refresh();
  };

  useEffect(() => {
    if (!open) return;
    void refresh();
    void api.providers.list().then((r) => {
      if (r.ok) setProviderId(r.data.find((p) => (p.kind === 'agent-cli' || p.kind === 'claude-code') && p.enabled)?.id ?? null);
    });
    const t = setInterval(() => void refresh(), 2000);
    return () => clearInterval(t);
  }, [open, api, refresh]);

  const parse = (): unknown | null => {
    try {
      return JSON.parse(text);
    } catch {
      setNote('The plan is not valid JSON.');
      return null;
    }
  };
  const check = async () => {
    const plan = parse();
    if (!plan) return;
    const r = await api.missions.check({ plan: plan as never });
    setNote(!r.ok ? r.message : r.data.ok ? `Plan is valid. Order: ${r.data.order.join(' → ')}` : r.data.errors.join(' '));
  };
  const start = async () => {
    const plan = parse();
    if (!plan || !providerId) return setNote(providerId ? null : 'Connect an agent in the Assistant first.');
    setBusy(true);
    const r = await api.missions.start({ providerId, plan: plan as never });
    setBusy(false);
    setNote(r.ok ? `Started ${r.data.missionId}` : r.message);
    void refresh();
  };
  const createTree = async () => {
    const r = await api.missions['worktree-create']({ name: treeName });
    setNote(r.ok ? `Created worktree ${r.data.nodeId}.` : r.message);
    if (r.ok) setTreeName('');
    void refresh();
  };
  // The main process asks for each confirmation (worktree, then branch); declining either keeps that thing.
  const removeTree = async (t: WorktreeInfo, deleteBranch: boolean) => {
    const r = await api.missions['worktree-remove']({ missionId: t.missionId, nodeId: t.nodeId, deleteBranch });
    setNote(!r.ok ? r.message : r.data.removed ? `Removed worktree ${t.nodeId}${r.data.branchDeleted ? ' and its branch' : '; its branch is kept'}.` : 'Not removed.');
    void refresh();
  };
  const review = async (missionId: string, nodeId: string) => {
    const r = await api.missions.review({ missionId, nodeId });
    if (r.ok) setDiff({ key: `${missionId}/${nodeId}`, patch: r.data.patch, truncated: r.data.truncated });
    else setNote(r.message);
  };
  const merge = async (missionId: string, nodeId: string) => {
    const r = await api.missions.apply({ missionId, nodeId });
    if (!r.ok) setNote(r.message);
    else if (r.data.merged) setNote(`Merged ${nodeId} into your working tree, uncommitted. Run checks in Proof Mode: it reports the result as dirty (uncommitted merge) on the current revision.`);
    else setNote(r.data.reason === 'declined' ? 'Not merged.' : r.data.reason === 'empty' ? 'Nothing to merge: this step left no changes on its branch. Your files are unchanged.' : `Not merged (${r.data.reason}): ${r.data.files.join(', ') || 'no files'}. Your files are unchanged.`);
    void refresh();
  };

  return (
    <section className="proof-panel" aria-label="Mission Control">
      <div className="proof-head">
        <button type="button" className="fold-btn" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          <Icon name={open ? 'chevronDown' : 'chevronRight'} />
          <strong>Missions</strong>
        </button>
      </div>
      {open ? (
        <>
          <p className="small muted">One agent at a time, each in its own git worktree outside your project. A worktree isolates changes for review; it is not a sandbox. Nothing is merged without your yes.</p>
          <textarea className="mission-plan" aria-label="Mission plan (JSON)" value={text} spellCheck={false} rows={8} onChange={(e) => setText(e.target.value)} />
          <div className="mission-actions">
            <Button variant="ghost" label="Check plan" onClick={() => void check()} />
            <Button variant="ghost" label={busy ? 'Starting…' : 'Start mission'} onClick={() => void start()} isDisabled={busy} />
          </div>
          {note ? <p className="small" role="status" data-testid="mission-note">{note}</p> : null}
          {pending.length > 0 ? (
            <div className="mission-card" data-testid="mission-approvals">
              <p className="small"><strong>Waiting for your approval</strong> (writes this file only; runs nothing)</p>
              {pending.map((it) => (
                <div key={it.patch.id} className="proof-item">
                  <span className="small"><strong>{it.patch.path}</strong>{owner(it.taskId) ? ` · ${owner(it.taskId)}` : ''}</span>
                  <pre className="proof-evidence">{it.patch.diff}</pre>
                  <span className="mission-actions">
                    <Button variant="ghost" label="Approve and write" onClick={() => void decide(it, 'approve')} />
                    <Button variant="ghost" label="Reject" onClick={() => void decide(it, 'reject')} />
                  </span>
                </div>
              ))}
            </div>
          ) : null}
          <div className="mission-card" data-testid="worktree-manager">
            <p className="small"><strong>Worktrees</strong> <span className="muted">Folders outside your project, one branch each. Removing one asks first; your project is never touched.</span></p>
            <div className="mission-actions">
              <input aria-label="New worktree name" className="mission-plan" style={{ minHeight: 0 }} value={treeName} placeholder="name (a-z, 0-9, -)" onChange={(e) => setTreeName(e.target.value)} />
              <Button variant="ghost" label="Create worktree" onClick={() => void createTree()} isDisabled={!treeName} />
            </div>
            <ul className="proof-list">
              {trees.map((t) => (
                <li key={`${t.missionId}/${t.nodeId}`} className="proof-item" data-testid="worktree-row">
                  <span className="small">
                    <strong>{t.missionId}/{t.nodeId}</strong> · {t.state} · {t.branch || 'detached'}
                    {t.dirty ? ` · ${t.dirty} uncommitted` : ''}
                    {t.ahead ? ` · ${t.ahead} commit(s) ahead` : ''}
                    {t.locked ? ' · locked' : ''}
                    {t.prunable ? ' · missing on disk' : ''}
                  </span>
                  {t.state === 'running' || t.locked ? null : (
                    <span className="mission-actions">
                      <Button variant="ghost" label={`Remove ${t.nodeId}`} onClick={() => void removeTree(t, false)} />
                      <Button variant="ghost" label={`Remove ${t.nodeId} and branch`} onClick={() => void removeTree(t, true)} />
                    </span>
                  )}
                </li>
              ))}
            </ul>
            {trees.length === 0 ? <p className="small muted">No worktrees.</p> : null}
          </div>
          <div className="mission-card" data-testid="agent-tasks">
            <p className="small"><strong>Agent tasks</strong></p>
            <ul className="proof-list">
              {tasks.map((t) => (
                <li key={t.id} className="proof-item small">
                  {t.title ?? t.id} · {t.status}
                  {owner(t.id) ? ` · ${owner(t.id)}` : ''}
                </li>
              ))}
            </ul>
            {tasks.length === 0 ? <p className="small muted">No tasks yet.</p> : null}
          </div>
          {missions.map((m) => (
            <div key={m.missionId} className="mission-card">
              <p className="small">
                <strong>{m.missionId}</strong> {m.running ? '· running' : ''}
                {m.running ? <span className="muted"> Workers ask before writing files; approve below. </span> : null}
                {m.memory ? <span className="muted" data-testid="mission-memory"> Memory pinned: {m.memory.parts.join(', ') || 'none'}. </span> : null}
                {m.running ? <Button variant="ghost" label="Cancel" onClick={() => void api.missions.cancel({ missionId: m.missionId }).then(refresh)} /> : null}
                {!m.running && Object.values(m.nodes).some((n) => n.branch) ? (
                  <Button variant="ghost" label="Delete worktrees" onClick={() => void api.missions.discard({ missionId: m.missionId }).then(refresh)} />
                ) : null}
              </p>
              <ul className="proof-list">
                {Object.entries(m.nodes).map(([id, n]) => (
                  <li key={id} className="proof-item">
                    <span className="small">
                      <strong>{id}</strong> {n.state}
                      {n.merged ? ' · merged' : ''}
                      {n.error ? ` · ${n.error}` : ''}
                      {n.changed.length ? ` · ${n.changed.length} file(s)` : n.state === 'done' ? ' · no changes (nothing to merge)' : ''}
                    </span>
                    {n.state === 'done' && n.branch && !m.running ? (
                      <span className="mission-actions">
                        <Button variant="ghost" label="Review diff" onClick={() => void review(m.missionId, id)} />
                        {!n.merged ? <Button variant="ghost" label="Merge" onClick={() => void merge(m.missionId, id)} /> : null}
                      </span>
                    ) : null}
                    {diff?.key === `${m.missionId}/${id}` ? (
                      <pre className="proof-evidence">
                        {diff.patch}
                        {diff.truncated ? '\n… diff truncated' : ''}
                      </pre>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </>
      ) : null}
    </section>
  );
}
