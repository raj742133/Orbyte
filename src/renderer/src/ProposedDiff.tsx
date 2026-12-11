// In-editor review of a pending agent patch: a read-only Monaco diff (file now vs. file as proposed), one checkbox per
// change block, and Approve / Reject in the header. The text comes from main's patch engine over approvals:preview;
// deciding goes through the existing approvals:decide (with `keep` when some blocks are skipped), so main still
// re-checks the base hash before anything reaches disk. Patch text is untrusted: it is only ever shown as editor text.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import * as monaco from './monaco';
import { Icon } from './icons';
import { useApi } from './project-api';
import type { ApprovalPreview } from '../../shared/schemas/agent';
import { blockLabel, blockRanges, type ReviewDiffDetail } from './review-diff';

export function ProposedDiff({ review, language, theme, onClose, onDecided }: { review: ReviewDiffDetail; language: string; theme: string; onClose: () => void; onDecided?: (decision: 'approve' | 'reject') => void }) {
  const api = useApi();
  const host = useRef<HTMLDivElement>(null);
  const diffEd = useRef<monaco.editor.IStandaloneDiffEditor | null>(null);
  const [data, setData] = useState<ApprovalPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [skip, setSkip] = useState<ReadonlySet<number>>(new Set());

  useEffect(() => {
    let stale = false;
    setData(null);
    setError(null);
    setSkip(new Set());
    const load = review.source === 'ide' ? api.ide.diffPreview({ id: review.patchId }) : api.approvals.preview({ taskId: review.taskId, patchId: review.patchId });
    void Promise.resolve(load).then((r) => {
      if (stale) return;
      if (r.ok) setData(r.data);
      else setError(r.code === 'NOT_FOUND' ? 'This change is no longer waiting for a decision.' : r.message);
    });
    return () => {
      stale = true;
    };
  }, [api, review.taskId, review.patchId, review.source]);
  const ide = review.source === 'ide';

  const blocks = useMemo(() => (data ? blockRanges(data.diff) : []), [data]);

  // One read-only diff editor per preview.
  useEffect(() => {
    if (!data || !host.current) return;
    const ed = monaco.editor.createDiffEditor(host.current, {
      automaticLayout: true,
      readOnly: true,
      originalEditable: false,
      renderSideBySide: true,
      minimap: { enabled: false },
      links: false,
      theme,
    });
    const tag = encodeURIComponent(review.patchId);
    const original = monaco.editor.createModel(data.base ?? '', language, monaco.Uri.from({ scheme: 'orbyte-review', path: `/${tag}/before/${data.path}` }));
    const modified = monaco.editor.createModel(data.proposed, language, monaco.Uri.from({ scheme: 'orbyte-review', path: `/${tag}/after/${data.path}` }));
    ed.setModel({ original, modified });
    diffEd.current = ed;
    return () => {
      diffEd.current = null;
      ed.dispose();
      original.dispose();
      modified.dispose();
    };
  }, [data, language, theme, review.patchId]);

  // Skipped blocks are dimmed on the proposed side so the checkbox state is visible in the code too.
  useEffect(() => {
    const ed = diffEd.current?.getModifiedEditor();
    if (!ed) return;
    const marks = blocks
      .filter((b) => skip.has(b.index) && b.added > 0)
      .map((b) => ({ range: new monaco.Range(b.newStart, 1, b.newEnd, 1), options: { isWholeLine: true, className: 'review-skipped-line' } }));
    const col = ed.createDecorationsCollection(marks);
    return () => col.clear();
  }, [blocks, skip, data]);

  const kept = blocks.map((b) => b.index).filter((i) => !skip.has(i));
  const reveal = (line: number) => {
    const ed = diffEd.current?.getModifiedEditor();
    if (!ed) return;
    ed.revealLineInCenter(Math.max(1, line));
    ed.setPosition({ lineNumber: Math.max(1, line), column: 1 });
  };
  const decide = async (decision: 'approve' | 'reject') => {
    setBusy(true);
    const keep = decision === 'approve' && skip.size > 0 ? kept : undefined;
    const r = ide
      ? await api.ide.diffDecide({ id: review.patchId, decision: decision === 'approve' ? 'accept' : 'reject', ...(keep ? { keep } : {}) })
      : await api.approvals.decide({ taskId: review.taskId, patchId: review.patchId, decision, ...(keep ? { keep } : {}) });
    setBusy(false);
    if (r.ok) {
      onDecided?.(decision);
      onClose();
    } else setError(r.message);
  };

  return (
    <section className="proposed-diff" aria-label={`Proposed change to ${review.path}`} data-testid="proposed-diff">
      <div className="proposed-diff-head">
        <Icon name="fileCode" />
        <span className="proposed-diff-path" title={review.path}>
          {review.path}
        </span>
        {ide ? <span className="chip" data-testid="ide-diff-source">Claude Code (terminal)</span> : null}
        <span className="chip">{data?.base === null ? 'New file' : 'Proposed edit'}</span>
        <span className="proposed-diff-actions">
          <Button
            variant="secondary"
            label={(ide ? 'Accept' : 'Approve') + (skip.size === 0 ? '' : ` ${kept.length} of ${blocks.length}`)}
            icon={<Icon name="check" />}
            isDisabled={busy || !data || kept.length === 0}
            onClick={() => void decide('approve')}
            tooltip={
              ide
                ? 'Lets Claude Code in the terminal make this edit (it writes the file itself). Unchecked changes keep the old lines. Allows nothing else.'
                : 'Writes this file only if it has not changed since the patch was prepared. Unchecked changes keep the old lines. Runs nothing.'
            }
          />
          <Button variant="ghost" label="Reject" icon={<Icon name="x" />} isDisabled={busy || !data} onClick={() => void decide('reject')} />
          <button type="button" className="tab-close" aria-label="Close review" title={ide ? 'Close review (Claude Code keeps waiting; you can still answer in the terminal)' : 'Close review (the change stays pending)'} onClick={onClose}>
            <Icon name="x" />
          </button>
        </span>
      </div>
      {blocks.length > 0 ? (
        <ol className="proposed-diff-blocks" aria-label="Changes in this edit">
          {blocks.map((b) => (
            <li key={b.index} data-skip={skip.has(b.index) ? '' : undefined}>
              <label>
                <input
                  type="checkbox"
                  checked={!skip.has(b.index)}
                  aria-label={`Keep change ${b.index + 1}`}
                  disabled={busy}
                  onChange={() =>
                    setSkip((cur) => {
                      const next = new Set(cur);
                      if (!next.delete(b.index)) next.add(b.index);
                      return next;
                    })
                  }
                />
                <span>Change {b.index + 1}</span>
              </label>
              <button type="button" className="linklike small" onClick={() => reveal(b.newStart)}>
                {blockLabel(b)}
              </button>
              <span className="diff-count">
                <span className="add">+{b.added}</span> <span className="del">−{b.removed}</span>
              </span>
            </li>
          ))}
        </ol>
      ) : null}
      {error ? (
        <p role="alert" className="error proposed-diff-error">
          {error}
        </p>
      ) : null}
      {!data && !error ? <p className="muted proposed-diff-loading">Loading the proposed change…</p> : null}
      <div ref={host} className="proposed-diff-host" hidden={!data} />
    </section>
  );
}
