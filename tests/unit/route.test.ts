// Per-turn auto-routing (pure) and the shared Antigravity model helpers.
import { describe, expect, it } from 'vitest';
import { DEFAULT_FRONTEND_PATTERNS, globToRegExp, isPlanningPrompt, matchesAny, mentionedPaths, routeTurn } from '../../src/main/agent/route';
import { recentChangedFiles } from '../../src/main/agent/tasks';
import { agyModelLabel, AGY_MODELS, slugHasEffort } from '../../src/shared/agy-models';
import { TaskAutoRoute, TaskRunRequest } from '../../src/shared/schemas/agent';
import { buildSwitchHandoff, lastRunKind } from '../../src/main/context/injection';

const ev = (type: string, summary = '', payload: unknown = {}) => ({ type, summary, redactedPayloadJson: JSON.stringify(payload) });

describe('globs', () => {
  it('matches ** at any depth, * within a segment', () => {
    expect(globToRegExp('src/renderer/**').test('src/renderer/src/App.tsx')).toBe(true);
    expect(globToRegExp('**/*.tsx').test('App.tsx')).toBe(true);
    expect(globToRegExp('**/*.tsx').test('a/b/App.tsx')).toBe(true);
    expect(globToRegExp('*.css').test('a/x.css')).toBe(false);
    expect(globToRegExp('src/*.ts').test('src/a.ts')).toBe(true);
    expect(matchesAny('src\\renderer\\x.ts', DEFAULT_FRONTEND_PATTERNS)).toBe(true);
    expect(matchesAny('src/main/index.ts', DEFAULT_FRONTEND_PATTERNS)).toBe(false);
    expect(matchesAny('styles/app.SCSS', DEFAULT_FRONTEND_PATTERNS)).toBe(true);
  });
  it('treats regex characters in patterns literally', () => {
    expect(globToRegExp('a+b.css').test('a+b.css')).toBe(true);
    expect(globToRegExp('a+b.css').test('aab.css')).toBe(false);
  });
});

describe('mentionedPaths', () => {
  it('finds @mentions and bare relative paths, skipping versions, urls and ..', () => {
    expect(mentionedPaths('fix @src/renderer/App.tsx and styles/app.css, see v1.2.3')).toEqual(['src/renderer/App.tsx', 'styles/app.css']);
    expect(mentionedPaths('look at ../secret.txt')).toEqual([]);
    expect(mentionedPaths('no files here')).toEqual([]);
  });
});

describe('routeTurn', () => {
  it('routes frontend-only mentioned files to Antigravity with a reason naming the file', () => {
    const r = routeTurn('make the header blue', ['src/renderer/src/App.tsx', 'src/renderer/styles/app.css'], []);
    expect(r.kind).toBe('agent-cli');
    expect(r.reason).toBe('matched src/renderer/src/App.tsx +1');
  });
  it('keeps mixed turns, planning prompts and turns without files on Claude Code', () => {
    expect(routeTurn('update both', ['src/renderer/App.tsx', 'src/main/index.ts'], []).kind).toBe('claude-code');
    expect(routeTurn('update both', ['src/renderer/App.tsx', 'src/main/index.ts'], []).reason).toMatch(/mixed turn/);
    expect(routeTurn('plan the architecture for the toolbar', ['src/renderer/App.tsx'], []).kind).toBe('claude-code');
    expect(routeTurn('hello', [], []).reason).toBe('no files to match');
    expect(routeTurn('fix the bug', ['src/main/x.ts'], []).kind).toBe('claude-code');
  });
  it('falls back to recently changed files when the prompt names none; prompt mentions win', () => {
    expect(routeTurn('tweak spacing', [], ['src/renderer/a.css']).reason).toBe('matched src/renderer/a.css (recent changes)');
    expect(routeTurn('tweak', ['src/main/a.ts'], ['src/renderer/a.css']).kind).toBe('claude-code');
  });
  it('uses custom patterns', () => {
    expect(routeTurn('x', ['web/page.vue'], [], ['web/**']).kind).toBe('agent-cli');
    expect(routeTurn('x', ['web/page.vue'], []).kind).toBe('claude-code');
  });
  it('flags planning-type prompts', () => {
    expect(isPlanningPrompt('Design doc for the IPC layer')).toBe(true);
    expect(isPlanningPrompt('make the button bigger')).toBe(false);
  });
});

describe('recentChangedFiles', () => {
  it('collects patch.applied and direct edits from the last two turns only', () => {
    const events = [ev('task.created', '', { prompt: 'a' }), ev('patch.applied', 'Applied old.ts'), ev('user.message', '', { prompt: 'b' }), ev('patch.applied', 'Applied src\\renderer\\x.css'), ev('user.message', '', { prompt: 'c' }), ev('agent.direct-edit', 'x', { paths: ['y.html'] })];
    expect(recentChangedFiles(events)).toEqual(['src/renderer/x.css', 'y.html']);
  });
});

describe('Antigravity models', () => {
  it('lists the verified Hydrogen ids and detects effort slugs including -xhigh', () => {
    expect(AGY_MODELS[0]![0]).toBe('gemini-4-hydrogen');
    expect(AGY_MODELS.map(([v]) => v)).toContain('gemini-4-hydrogen-xhigh');
    expect(slugHasEffort('gemini-4-hydrogen-xhigh')).toBe(true);
    expect(slugHasEffort('gemini-4-hydrogen-low')).toBe(true);
    expect(slugHasEffort('gemini-4-hydrogen')).toBe(false);
    expect(slugHasEffort(undefined)).toBe(false);
    expect(agyModelLabel('gemini-4-hydrogen', 'high')).toBe('Hydrogen high');
    expect(agyModelLabel('gemini-4-hydrogen-xhigh', 'low')).toBe('Hydrogen xhigh');
    expect(agyModelLabel(null)).toBe('Hydrogen');
  });
});

describe('schemas', () => {
  const base = { providerId: '00000000-0000-4000-8000-0000000000a1', prompt: 'x' };
  it('accepts a valid autoRoute and rejects bad patterns or extra keys', () => {
    expect(TaskRunRequest.safeParse({ ...base, autoRoute: { frontendProviderId: base.providerId, model: 'gemini-4-hydrogen', effort: 'xhigh', patterns: ['src/renderer/**'] } }).success).toBe(true);
    expect(TaskAutoRoute.safeParse({ frontendProviderId: base.providerId, patterns: ['$(rm -rf)'] }).success).toBe(false);
    expect(TaskAutoRoute.safeParse({ frontendProviderId: base.providerId, command: 'agy' }).success).toBe(false);
    expect(TaskAutoRoute.safeParse({ frontendProviderId: 'nope' }).success).toBe(false);
  });
});

describe('switch handoff', () => {
  it('reads the last run kind from provider.run (kind, then CLI name) or context.supplied', () => {
    expect(lastRunKind([ev('provider.run', 'Claude CLI run ok in 1s', { kind: 'agent-cli' })])).toBe('agent-cli');
    expect(lastRunKind([ev('provider.run', 'Claude CLI run ok in 1s')])).toBe('claude-code');
    expect(lastRunKind([ev('context.supplied', '', { providerKind: 'agent-cli' })])).toBe('agent-cli');
    expect(lastRunKind([])).toBe('');
  });
  it('summarises recent turns, changed files and decisions', () => {
    const text = buildSwitchHandoff({
      taskId: 't',
      title: 'Toolbar',
      status: 'completed',
      fromKind: 'claude-code',
      toKind: 'agent-cli',
      events: [ev('task.created', '', { prompt: 'make a toolbar' }), ev('model.response', '', { message: 'done it' }), ev('patch.applied', 'Applied src/renderer/T.tsx'), ev('approval.rejected', 'Rejected src/main/x.ts')],
    });
    expect(text).toContain('switched from Claude Code to Antigravity');
    expect(text).toContain('User asked: make a toolbar');
    expect(text).toContain('> Reply: done it');
    expect(text).toContain('Files changed in this chat: src/renderer/T.tsx');
    expect(text).toContain('Decisions: Rejected src/main/x.ts');
  });
});
