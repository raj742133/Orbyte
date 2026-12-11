import { describe, expect, it } from 'vitest';
import { stepText } from '../../src/main/providers/agent-cli';

describe('agy step text', () => {
  it('shows the tool and its target path from a real agy 1.5.3 tool step', () => {
    const t = stepText({ event: 'step_update', step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'write_file', tool_info: { name: 'write_file', parameters: { Path: 'C:\tmp\b.txt' } } });
    expect(t).toBe('write_file: C:\tmp\b.txt');
  });
  it('still falls back to the step index', () => {
    expect(stepText({ step_index: 1, state: 'DONE' })).toBe('Step 1 (done)');
  });
});
