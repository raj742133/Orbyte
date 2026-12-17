// Flight Recorder timeline for one chat: every recorded step (messages, agent runs, patches, approvals, commands,
// errors) on a scrubber. Drag or use the arrow keys to move through the run; each step shows what happened and why.
// "Fork from here" starts a new chat from that step; on a message, "Undo from here" reverts the changes applied at or
// after it (newest first), keeping earlier ones. Payloads are shown as recorded: redacted text, never executed.
import { useEffect, useMemo, useState } from 'react';

export interface TimelineEvent {
  id: string;
  timestamp: number;
  type: string;
  summary: string;
  redactedPayloadJson: string;
}

const LABEL: Record<string, string> = {
  'user.message': 'You asked',
  'model.response': 'Agent answered',
  'provider.run': 'Agent run',
  'patch.prepared': 'Change proposed',
  'approval.requested': 'Waiting for approval',
  'approval.granted': 'Approved',
  'approval.rejected': 'Rejected',
  'approval.partial': 'Partly approved',
  'patch.applied': 'Change applied',
  'patch.failed': 'Change failed',
  'task.undone': 'Undone',
  'fork.created': 'Forked',
  'context.compacted': 'Conversation compacted',
  'route.decided': 'Agent chosen',
  'provider.switched': 'Agent switched',
  error: 'Error',
};
const kindClass = (t: string) => (t === 'error' || t === 'patch.failed' ? 'bad' : t.startsWith('patch.') || t.startsWith('approval.') ? 'change' : t === 'user.message' ? 'you' : 'agent');

/** The steps worth showing (housekeeping events are left out). Exported for tests. */
export function timelineSteps(events: readonly TimelineEvent[]): TimelineEvent[] {
  return events.filter((e) => !['task.created', 'task.status', 'checkpoint.not-persisted', 'context.supplied', 'context.open-file'].includes(e.type));
}

/** The reason or detail an agent gave for a step, from its payload (message, reason, summary), if any. */
export function stepDetail(e: TimelineEvent): string {
  try {
    const p = JSON.parse(e.redactedPayloadJson) as Record<string, unknown>;
    for (const k of ['message', 'reason', 'text', 'prompt', 'command', 'path', 'model']) {
      const v = p[k];
      if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 1200);
    }
  } catch {
    /* not JSON: summary only */
  }
  return '';
}

export function RunTimeline({ events, busy, onFork, onUndoFrom, onClose }: { events: readonly TimelineEvent[]; busy: boolean; onFork: (eventId: string) => void; onUndoFrom: (eventId: string) => void; onClose: () => void }) {
  const steps = useMemo(() => timelineSteps(events), [events]);
  const [at, setAt] = useState(Math.max(0, steps.length - 1));
  useEffect(() => setAt((i) => Math.min(i, Math.max(0, steps.length - 1))), [steps.length]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [onClose]);
  const cur = steps[at];
  const t0 = steps[0]?.timestamp ?? 0;
  return (
    <div className="finder-backdrop" onMouseDown={onClose}>
      <section className="run-timeline" role="dialog" aria-label="Run timeline" onMouseDown={(e) => e.stopPropagation()}>
        <header className="usage-history-head">
          <h2>Run timeline</h2>
          <button type="button" className="btn small ghost" onClick={onClose}>Close</button>
        </header>
        {steps.length === 0 ? (
          <p className="muted small">Nothing recorded yet.</p>
        ) : (
          <>
            <input
              type="range"
              className="run-scrub"
              aria-label="Step"
              min={0}
              max={steps.length - 1}
              value={at}
              onChange={(e) => setAt(Number(e.target.value))}
            />
            <ol className="run-steps" aria-label="Steps">
              {steps.map((s, i) => (
                <li key={s.id} className={`run-step ${kindClass(s.type)}`} aria-current={i === at ? 'step' : undefined}>
                  <button type="button" className="linklike" onClick={() => setAt(i)}>
                    <span className="run-step-time">+{Math.round((s.timestamp - t0) / 1000)}s</span>
                    <span className="run-step-label">{LABEL[s.type] ?? s.type}</span>
                    <span className="run-step-sum">{s.summary}</span>
                  </button>
                </li>
              ))}
            </ol>
            {cur ? (
              <div className="run-detail" aria-label="Step detail">
                <p>
                  <strong>{LABEL[cur.type] ?? cur.type}</strong> · step {at + 1} of {steps.length} · {new Date(cur.timestamp).toLocaleTimeString()}
                </p>
                <p className="run-detail-sum">{cur.summary}</p>
                {stepDetail(cur) && stepDetail(cur) !== cur.summary ? <pre className="run-detail-text">{stepDetail(cur)}</pre> : null}
                <div className="run-detail-actions">
                  <button type="button" className="btn small" disabled={busy} onClick={() => onFork(cur.id)}>Fork from here</button>
                  {cur.type === 'user.message' ? (
                    <button type="button" className="btn small ghost" disabled={busy} title="Reverts the changes applied at or after this message, newest first. Earlier changes stay." onClick={() => onUndoFrom(cur.id)}>
                      Undo from here
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}
          </>
        )}
      </section>
    </div>
  );
}
