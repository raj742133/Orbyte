// TESTING.md #11: token contrast over the token table, accent isolation, focus ring.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ACCENTS } from '../../src/shared/schemas/app';

const css = readFileSync('src/renderer/styles/tokens.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const appCss = readFileSync('src/renderer/styles/app.css', 'utf8');

/** selector → { --token: value } */
function blocks(src: string): Map<string, Record<string, string>> {
  const out = new Map<string, Record<string, string>>();
  for (const m of src.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sel = m[1]!.trim();
    const decls = out.get(sel) ?? {};
    for (const d of m[2]!.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) decls[d[1]!] = d[2]!.trim();
    out.set(sel, decls);
  }
  return out;
}
const B = blocks(css);
const rootVars = Object.assign({}, ...[...B].filter(([s]) => s === ':root').map(([, d]) => d)) as Record<string, string>;

/** Theme blocks match <html> only (the Astryx wrapper also carries data-theme; see tokens.css). */
const themeSel = (theme: 'dark' | 'light'): string => `:where(:root)[data-theme='${theme}']`;
function scope(theme: 'dark' | 'light', accent: string): Record<string, string> {
  return { ...rootVars, ...B.get(themeSel(theme)), ...B.get(`[data-accent='${accent}']`) };
}
function resolveVar(vars: Record<string, string>, value: string, depth = 0): string {
  if (depth > 10) throw new Error(`var cycle at ${value}`);
  const m = /^var\((--[\w-]+)\)$/.exec(value);
  if (!m) return value;
  const next = vars[m[1]!];
  if (next === undefined) throw new Error(`undefined token ${m[1]}`);
  return resolveVar(vars, next, depth + 1);
}
function luminance(hex: string): number {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? [...h].map((c) => c + c).join('') : h;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
function contrast(a: string, b: string): number {
  const [l1, l2] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (l1! + 0.05) / (l2! + 0.05);
}

const TEXT = ['--text-primary', '--text-secondary', '--text-muted', '--status-danger', '--status-ok', '--status-warn'];
const SURFACES = ['--surface-0', '--surface-1', '--surface-2'];

describe.each(['dark', 'light'] as const)('%s theme', (theme) => {
  const v = scope(theme, 'blue');
  for (const fg of TEXT)
    for (const bg of SURFACES)
      it(`${fg} on ${bg} ≥ 4.5:1`, () => {
        expect(contrast(resolveVar(v, `var(${fg})`), resolveVar(v, `var(${bg})`))).toBeGreaterThanOrEqual(4.5);
      });

  for (const bg of SURFACES) {
    it(`focus colour on ${bg} ≥ 3:1`, () => {
      expect(contrast(resolveVar(v, 'var(--focus-color)'), resolveVar(v, `var(${bg})`))).toBeGreaterThanOrEqual(3);
    });
    it(`strong border on ${bg} ≥ 3:1`, () => {
      expect(contrast(resolveVar(v, 'var(--border-strong)'), resolveVar(v, `var(${bg})`))).toBeGreaterThanOrEqual(3);
    });
  }

  it.each(ACCENTS)('accent-on on %s accent ≥ 4.5:1', (accent) => {
    const a = scope(theme, accent);
    expect(contrast(resolveVar(a, 'var(--accent-on)'), resolveVar(a, 'var(--accent-solid)'))).toBeGreaterThanOrEqual(4.5);
  });
});

describe('accent isolation', () => {
  it.each(ACCENTS)('[data-accent=%s] only defines --accent-* tokens', (accent) => {
    const decls = B.get(`[data-accent='${accent}']`);
    expect(decls).toBeDefined();
    expect(Object.keys(decls!).sort()).toEqual(['--accent-on', '--accent-solid']);
  });

  it('status and diff tokens do not reference accent tokens', () => {
    for (const theme of ['dark', 'light'] as const) {
      for (const [k, val] of Object.entries(B.get(themeSel(theme))!)) {
        if (/^--(status|diff)-/.test(k)) expect(val).not.toMatch(/accent/);
      }
    }
  });

  it('every accent has a picker swatch', () => {
    for (const a of ACCENTS) expect(B.get(`[data-swatch='${a}']`)).toBeDefined();
  });
});

describe('focus ring', () => {
  it(':focus-visible uses the focus-ring token', () => {
    expect(appCss).toMatch(/:focus-visible\s*\{[^}]*outline:\s*var\(--focus-ring\)/);
  });
  it('--focus-ring does not depend on the accent', () => {
    expect(rootVars['--focus-ring']).not.toMatch(/accent/);
  });
});
