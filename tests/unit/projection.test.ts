// OUC-2 UT8 / S9 / E5: the managed-block planner. Pure functions, no disk.
import { describe, expect, it } from 'vitest';
import { BLOCK_BEGIN, BLOCK_END, blockSha, planAgentsBlock, planClaudeImport, removeAgentsBlock } from '../../src/main/context/projection';

const BODY = '# Project memory\n- RULE-ONE';
const written = (before: string) => {
  const p = planAgentsBlock(before, BODY, null);
  if (!p.ok) throw new Error(p.conflict);
  return p;
};

describe('planAgentsBlock', () => {
  it('creates a file when none exists', () => {
    const p = planAgentsBlock(null, BODY, null);
    expect(p).toMatchObject({ ok: true, mode: 'create' });
    if (p.ok) expect(p.after).toBe(`${BLOCK_BEGIN}\n${BODY}\n${BLOCK_END}\n`);
  });

  it('appends after user text and leaves that text byte-identical', () => {
    const user = '# My rules\n\nDo not touch prod.\n';
    const p = written(user);
    expect(p.mode).toBe('append');
    expect(p.after.startsWith(user)).toBe(true);
  });

  it('replaces only our block when the last written hash matches; outside text is unchanged', () => {
    const user = 'top  \r\nkept\r\n';
    const first = written(user + '\n'.repeat(0));
    const withTail = first.after + 'tail line  \n';
    const next = planAgentsBlock(withTail, '# New\n- RULE-TWO', first.bodySha);
    expect(next).toMatchObject({ ok: true, mode: 'replace' });
    if (next.ok) {
      expect(next.after.startsWith(user)).toBe(true);
      expect(next.after.endsWith('tail line  \n')).toBe(true);
      expect(next.after).toContain('RULE-TWO');
      expect(next.after).not.toContain('RULE-ONE');
    }
  });

  it('is a noop when nothing changed', () => {
    const first = written('hi\n');
    expect(planAgentsBlock(first.after, BODY, first.bodySha)).toMatchObject({ ok: true, mode: 'noop' });
  });

  it('E5: a block edited by hand is a conflict, never overwritten', () => {
    const first = written('hi\n');
    const edited = first.after.replace('RULE-ONE', 'MY-EDIT');
    const p = planAgentsBlock(edited, '# New', first.bodySha);
    expect(p.ok).toBe(false);
  });

  it('a block with no recorded hash (not written by Orbyte) is a conflict', () => {
    const foreign = `${BLOCK_BEGIN}\nsomeone else\n${BLOCK_END}\n`;
    expect(planAgentsBlock(foreign, BODY, null).ok).toBe(false);
  });

  it('S9: duplicated, nested, unbalanced or misspelt markers are conflicts', () => {
    const sha = blockSha(BODY);
    const cases = [
      `${BLOCK_BEGIN}\n${BODY}\n${BLOCK_END}\n${BLOCK_BEGIN}\n${BODY}\n${BLOCK_END}\n`,
      `${BLOCK_BEGIN}\n${BLOCK_BEGIN}\n${BODY}\n${BLOCK_END}\n`,
      `${BLOCK_BEGIN}\n${BODY}\n`,
      `${BLOCK_END}\n${BODY}\n${BLOCK_BEGIN}\n`,
      `<!-- orbyte:context:begin v2 -->\nx\n${BLOCK_END}\n`,
    ];
    for (const c of cases) expect(planAgentsBlock(c, BODY, sha).ok).toBe(false);
  });

  it('S9: marker text inside a fenced code block is ordinary text', () => {
    const doc = '```\n' + BLOCK_BEGIN + '\n' + BLOCK_END + '\n```\n';
    const p = planAgentsBlock(doc, BODY, null);
    expect(p).toMatchObject({ ok: true, mode: 'append' });
    if (p.ok) expect(p.after.startsWith(doc)).toBe(true);
  });

  it('refuses an empty body and one over 8,000 characters', () => {
    expect(planAgentsBlock(null, '  ', null).ok).toBe(false);
    expect(planAgentsBlock(null, 'x'.repeat(8001), null).ok).toBe(false);
  });

  it('keeps CRLF files CRLF', () => {
    const p = written('a\r\nb\r\n');
    expect(p.after.replace(/\r\n/g, '')).not.toContain('\n');
  });
});

describe('planClaudeImport', () => {
  it('never creates CLAUDE.md', () => expect(planClaudeImport(null)).toEqual({ ok: true, mode: 'none', after: null }));
  it('appends one @AGENTS.md line, once', () => {
    const p = planClaudeImport('# Claude\nrules');
    expect(p).toMatchObject({ ok: true, mode: 'append', after: '# Claude\nrules\n@AGENTS.md\n' });
    expect(planClaudeImport('x\n@AGENTS.md\n')).toMatchObject({ mode: 'noop' });
  });
});

describe('removeAgentsBlock', () => {
  it('removes only our block when untouched; refuses after a hand edit', () => {
    const first = written('keep me\n');
    const r = removeAgentsBlock(first.after, first.bodySha);
    expect(r).toMatchObject({ ok: true });
    if (r.ok) expect(r.after).toBe('keep me\n');
    expect(removeAgentsBlock(first.after.replace('RULE-ONE', 'X'), first.bodySha).ok).toBe(false);
  });
});
