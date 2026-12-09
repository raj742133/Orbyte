// Chat turns and per-turn agent labels in the Assistant (pure).
import { describe, expect, it } from 'vitest';
import { agentModelLabel, splitFences, turnsOf } from '../../src/renderer/src/assistant-turns';

let n = 0;
const ev = (type: string, payload: unknown = {}, summary = '', artifactId?: string) => ({ id: `e${++n}`, type, summary, redactedPayloadJson: JSON.stringify(payload), ...(artifactId ? { artifactId } : {}) });

describe('turnsOf', () => {
  it('splits by prompt and labels each turn with the agent that ran it', () => {
    const turns = turnsOf([
      ev('task.created', { prompt: 'plan it' }),
      ev('provider.run', { kind: 'claude-code', model: 'claude-opus-5', status: 'ok' }, 'Claude CLI run ok in 2.0s'),
      ev('model.response', { message: 'planned' }),
      ev('user.message', { prompt: 'style @src/renderer/App.tsx' }),
      ev('route.decided', { kind: 'agent-cli', reason: 'matched src/renderer/App.tsx', model: 'gemini-4-hydrogen', effort: 'high' }),
      ev('provider.switched', { fromKind: 'claude-code', toKind: 'agent-cli', reason: 'auto' }),
      ev('provider.run', { kind: 'agent-cli', status: 'failed' }, 'Antigravity CLI run failed in 1.0s'),
      ev('error', {}, 'quota'),
    ]);
    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({ asked: 'plan it', replies: ['planned'], failed: false, agent: { kind: 'claude-code', model: 'claude-opus-5' } });
    expect(turns[1]!.agent).toMatchObject({ kind: 'agent-cli', routeReason: 'matched src/renderer/App.tsx', switched: 'auto', effort: 'high' });
    expect(turns[1]!.failed).toBe(true);
    expect(agentModelLabel(turns[1]!.agent)).toBe('Hydrogen high');
    expect(agentModelLabel(turns[0]!.agent)).toBe('claude-opus-5');
  });
  it('reads older provider.run records without a kind from the CLI name', () => {
    const t = turnsOf([ev('task.created', { prompt: 'x' }), ev('provider.run', { status: 'ok' }, 'Antigravity CLI run ok in 3s')]);
    expect(t[0]!.agent.kind).toBe('agent-cli');
  });
});

describe('splitFences', () => {
  it('separates fenced code (dropping the language line) from text, and leaves an unclosed fence as text', () => {
    expect(splitFences('see\n```ts\nconst a = 1;\n```\ndone')).toEqual([
      { code: false, text: 'see\n', lang: '' },
      { code: true, text: 'const a = 1;', lang: 'ts' },
      { code: false, text: '\ndone', lang: '' },
    ]);
    expect(splitFences('no code')).toEqual([{ code: false, text: 'no code', lang: '' }]);
    expect(splitFences('a ```x``` b ```y').map((p) => p.code)).toEqual([false, true, false, false]);
  });
});
