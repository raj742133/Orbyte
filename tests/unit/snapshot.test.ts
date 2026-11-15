import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { changedPaths, snapshotTree } from '../../src/main/agent/snapshot';
import { conversationOf } from '../../src/main/agent/tasks';

describe('direct edit detection', () => {
  it('reports added, changed and removed files, ignoring node_modules', async () => {
    const root = mkdtempSync(join(tmpdir(), 'orbyte-snap-'));
    try {
      writeFileSync(join(root, 'a.txt'), 'one');
      writeFileSync(join(root, 'gone.txt'), 'x');
      mkdirSync(join(root, 'node_modules'));
      writeFileSync(join(root, 'node_modules', 'm.js'), '1');
      const before = await snapshotTree(root);
      writeFileSync(join(root, 'a.txt'), 'two-longer');
      writeFileSync(join(root, 'new.txt'), 'n');
      rmSync(join(root, 'gone.txt'));
      writeFileSync(join(root, 'node_modules', 'm.js'), '22');
      expect(changedPaths(before, await snapshotTree(root))).toEqual(['a.txt', 'gone.txt', 'new.txt']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('puts direct edits into the follow-up seed', () => {
    const lines = conversationOf([{ type: 'agent.direct-edit', summary: 's', redactedPayloadJson: JSON.stringify({ paths: ['src/x.ts'] }) }]);
    expect(lines.join('\n')).toContain('edited these files directly');
    expect(lines.join('\n')).toContain('src/x.ts');
  });
});
