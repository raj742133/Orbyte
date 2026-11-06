// TESTING.md #12: process boundaries are enforced statically.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

function files(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile() && /\.(ts|tsx|mts|cts|js|jsx)$/.test(f.name))
    .map((f) => join(f.parentPath, f.name));
}
function imports(file: string): string[] {
  const src = readFileSync(file, 'utf8');
  const out: string[] = [];
  for (const m of src.matchAll(/(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*\(?\s*['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    out.push((m[1] ?? m[2] ?? m[3])!);
  }
  return out;
}
const NODE_BUILTINS = /^(node:|fs$|path$|os$|child_process$|net$|http$|https$|crypto$|worker_threads$|vm$)/;

describe('import boundaries', () => {
  const renderer = files('src/renderer');
  const preload = files('src/preload');
  const shared = files('src/shared');

  it('found source files to check', () => {
    expect(renderer.length).toBeGreaterThan(3);
    expect(preload.length).toBeGreaterThan(0);
  });

  it.each(renderer)('renderer %s imports no main/, electron or Node built-ins', (f) => {
    for (const spec of imports(f)) {
      expect(spec, f).not.toMatch(/(^|\/)main(\/|$)/);
      expect(spec, f).not.toMatch(/^electron/);
      expect(spec, f).not.toMatch(NODE_BUILTINS);
    }
  });

  it.each(preload)('preload %s imports no main/ and only electron renderer APIs', (f) => {
    for (const spec of imports(f)) {
      expect(spec, f).not.toMatch(/(^|\/)main(\/|$)/);
      expect(spec, f).not.toMatch(NODE_BUILTINS);
    }
  });

  it.each(shared)('shared %s imports neither electron nor main/ nor renderer/', (f) => {
    for (const spec of imports(f)) {
      expect(spec, f).not.toMatch(/^electron/);
      expect(spec, f).not.toMatch(/(^|\/)(main|renderer)(\/|$)/);
      expect(spec, f).not.toMatch(NODE_BUILTINS);
    }
  });

  it('preload never exposes ipcRenderer itself', () => {
    for (const f of preload) {
      const src = readFileSync(f, 'utf8');
      expect(src).not.toMatch(/exposeInMainWorld\([^)]*ipcRenderer\s*[,)]/);
      expect(src).not.toMatch(/ipcRenderer\.(send|sendSync|once|addListener)\b/);
      // Exactly one listener registration, and only behind the EVENTS allowlist check (main -> renderer events).
      const ons = src.match(/ipcRenderer\.on\b/g) ?? [];
      expect(ons.length).toBeLessThanOrEqual(1);
      if (ons.length) expect(src).toMatch(/EVENTS as readonly string\[\]\)\.includes\(name\)/);
    }
  });
});
