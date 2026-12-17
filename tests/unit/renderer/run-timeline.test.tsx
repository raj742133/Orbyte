import { describe, expect, it } from 'vitest';
import { stepDetail, timelineSteps } from '../../../src/renderer/src/RunTimeline';

const ev = (type: string, payload: object = {}, summary = type) => ({ id: type, timestamp: 1, type, summary, redactedPayloadJson: JSON.stringify(payload) });

describe('run timeline', () => {
  it('leaves housekeeping events out', () => {
    const s = timelineSteps([ev('task.created'), ev('user.message'), ev('task.status'), ev('patch.applied'), ev('context.supplied')]);
    expect(s.map((e) => e.type)).toEqual(['user.message', 'patch.applied']);
  });
  it("shows the agent's reason or message from the payload", () => {
    expect(stepDetail(ev('patch.prepared', { message: 'Fix the discount rounding' }))).toBe('Fix the discount rounding');
    expect(stepDetail(ev('user.message', { prompt: 'make it faster' }))).toBe('make it faster');
    expect(stepDetail({ ...ev('error'), redactedPayloadJson: 'not json' })).toBe('');
  });
});
