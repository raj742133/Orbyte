import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { describeTranscript, encodeProjectDir, listClaudeSessions, searchClaudeSessions } from '../../src/main/claude-sessions';
import { makeTempDir } from '../fixtures/temp-dirs';

const line = (o: unknown) => JSON.stringify(o);

describe('Claude Code sessions', () => {
  it('encodes the folder like Claude Code does', () => {
    expect(encodeProjectDir('C:\\Users\\a b\\My.App')).toBe('C--Users-a-b-My-App');
  });
  it('titles from a custom title, else the first real prompt; flags headless runs', () => {
    const head = [line({ type: 'user', message: { content: '<command-name>x</command-name>' } }), line({ type: 'user', message: { content: 'Fix the login bug' } })].join('\n');
    expect(describeTranscript(head, '')).toEqual({ title: 'Fix the login bug', headless: false });
    expect(describeTranscript(head, line({ type: 'custom-title', customTitle: 'Login fix' })).title).toBe('Login fix');
    expect(describeTranscript(line({ type: 'user', entrypoint: 'sdk-cli', message: { content: 'hi' } }), '').headless).toBe(true);
  });
  it('lists only interactive sessions of that folder, newest first', async () => {
    const home = makeTempDir(join(tmpdir(), 'orbyte-cs-'));
    const dir = join(home, 'projects', encodeProjectDir('C:\\work\\app'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '11111111-1111-4111-8111-111111111111.jsonl'), line({ type: 'user', entrypoint: 'cli', message: { content: 'Add tests' } }));
    writeFileSync(join(dir, '22222222-2222-4222-8222-222222222222.jsonl'), line({ type: 'user', entrypoint: 'sdk-cli', message: { content: 'headless' } }));
    writeFileSync(join(dir, 'notes.jsonl'), 'x');
    const list = await listClaudeSessions(home, 'C:\\work\\app');
    expect(list.map((s) => [s.id, s.title])).toEqual([['11111111-1111-4111-8111-111111111111', 'Add tests']]);
    expect(await listClaudeSessions(home, 'C:\\elsewhere')).toEqual([]);
  });
  it('finds message text in those sessions', async () => {
    const home = makeTempDir(join(tmpdir(), 'orbyte-cs-'));
    const dir = join(home, 'projects', encodeProjectDir('C:\w\b'));
    mkdirSync(dir, { recursive: true });
    const body = [line({ type: 'user', entrypoint: 'cli', message: { content: 'Start' } }), line({ type: 'assistant', message: { content: [{ type: 'text', text: 'The flaky retry loop is in net.ts' }] } })].join(String.fromCharCode(10));
    writeFileSync(join(dir, '33333333-3333-4333-8333-333333333333.jsonl'), body);
    const hits = await searchClaudeSessions(home, 'C:\w\b', 'RETRY loop');
    expect(hits).toEqual([{ id: '33333333-3333-4333-8333-333333333333', title: 'Start', snippet: 'The flaky retry loop is in net.ts' }]);
    expect(await searchClaudeSessions(home, 'C:\w\b', 'nothing here')).toEqual([]);
  });
});
