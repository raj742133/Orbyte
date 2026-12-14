// Windows keeps a dead parent's pid in ParentProcessId; a newer process can reuse that pid. Such links are stale.
import { describe, expect, it } from 'vitest';
import { parseProcessTable } from '../../src/main/process';

describe('parseProcessTable', () => {
  it('drops a parent link whose parent started after the child (reused pid)', () => {
    const t = parseProcessTable(['4 0 100', '1288 1272 200', '1272 900 5000', '5001 1272 6000', '77 4'].join('\r\n'));
    expect(t.get(1288)).toBe(1288); // csrss: its real parent 1272 exited at boot; today's 1272 is unrelated
    expect(t.get(5001)).toBe(1272); // a real child of today's 1272
    expect(t.get(77)).toBe(4); // no creation time: kept as reported
  });
});
