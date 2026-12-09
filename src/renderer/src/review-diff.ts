// "Review in editor": a pending patch card asks the Editor of its project to show the proposed change as a read-only
// Monaco diff. The window event only carries ids; the Editor fetches the text over approvals:preview (main re-checks
// that the patch is still waiting). blockRanges() numbers change blocks exactly like shared/diff-blocks, so a checkbox
// index is the same index approvals:decide `keep` and the patch engine's narrow() use.
export { blockLabel, blockRanges, type BlockRange } from '../../shared/diff-ranges';

export const REVIEW_DIFF_EVENT = 'orbyte:review-diff';
export interface ReviewDiffDetail {
  projectId: string;
  taskId: string;
  patchId: string;
  path: string;
  /** 'ide': an openDiff from Claude Code in Orbyte's terminal (patchId is the bridge's diff id, taskId is empty). */
  source?: 'agent' | 'ide';
}
export const openReview = (detail: ReviewDiffDetail): void => {
  window.dispatchEvent(new CustomEvent<ReviewDiffDetail>(REVIEW_DIFF_EVENT, { detail }));
};

