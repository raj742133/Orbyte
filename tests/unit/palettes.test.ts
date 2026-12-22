// Every colour theme must stay readable in both modes, and the picker list must match the stylesheet.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PALETTES } from '../../src/renderer/src/palettes';

const css = readFileSync('src/renderer/styles/palettes.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

function raw(id: string, mode: string): Record<string, string> {
  const start = css.indexOf(`[data-palette='${id}'][data-theme='${mode}']`);
  expect(start, `${id} ${mode} is missing`).toBeGreaterThanOrEqual(0);
  const body = css.slice(css.indexOf('{', start) + 1, css.indexOf('}', start));
  return Object.fromEntries([...body.matchAll(/(--p-[\w-]+)\s*:\s*(#[0-9a-f]{6})/gi)].map((m) => [m[1]!, m[2]!]));
}
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

describe.each(PALETTES.map((p) => p.id))('%s', (id) => {
  it.each(['dark', 'light'])('%s: text and status colours reach 4.5:1 on every reading surface', (mode) => {
    const p = raw(id, mode);
    for (const bg of ['--p-s0', '--p-panel', '--p-card'])
      for (const fg of ['--p-text', '--p-text2', '--p-muted', '--p-danger', '--p-ok', '--p-warn'])
        expect(contrast(p[fg]!, p[bg]!), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
  });
});
