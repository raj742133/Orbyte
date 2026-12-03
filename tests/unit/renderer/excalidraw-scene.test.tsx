// @vitest-environment jsdom
// Pure helpers behind the Excalidraw board: scene parsing (untrusted text) and the own-origin font source filter.
import { describe, expect, it } from 'vitest';
import { BLANK_SCENE, isExcalidrawPath, parseScene } from '../../../src/renderer/src/excalidraw-scene';
import { ownOriginSources } from '../../../src/renderer/src/excalidraw-assets';

describe('isExcalidrawPath', () => {
  it('matches the extension case-insensitively and nothing else', () => {
    expect(isExcalidrawPath('docs/a.excalidraw')).toBe(true);
    expect(isExcalidrawPath('A.EXCALIDRAW')).toBe(true);
    expect(isExcalidrawPath('a.excalidraw.json')).toBe(false);
    expect(isExcalidrawPath('a.json')).toBe(false);
    expect(isExcalidrawPath(undefined)).toBe(false);
    expect(isExcalidrawPath('')).toBe(false);
  });
});

describe('parseScene', () => {
  it('treats an empty file as a blank board', () => {
    expect(parseScene('  \n')).toEqual({ ok: true, scene: { elements: [], appState: {}, files: {} } });
  });
  it('accepts the blank scene Orbyte writes, and keeps appState and files', () => {
    expect(parseScene(BLANK_SCENE).ok).toBe(true);
    const r = parseScene(JSON.stringify({ type: 'excalidraw', elements: [{ id: 'a' }], appState: { gridSize: 20 }, files: { f: {} } }));
    expect(r).toEqual({ ok: true, scene: { elements: [{ id: 'a' }], appState: { gridSize: 20 }, files: { f: {} } } });
  });
  it('rejects damaged or foreign files instead of throwing', () => {
    expect(parseScene('{not json')).toMatchObject({ ok: false });
    expect(parseScene('[]')).toMatchObject({ ok: false });
    expect(parseScene('{"type":"excalidraw"}')).toMatchObject({ ok: false });
    expect(parseScene('{"type":"other","elements":[]}')).toMatchObject({ ok: false });
  });
  it('ignores a non-object appState or files', () => {
    expect(parseScene('{"elements":[],"appState":"x","files":[1]}')).toEqual({ ok: true, scene: { elements: [], appState: {}, files: {} } });
  });
});

describe('ownOriginSources', () => {
  const local = `url(${window.location.origin}/excalidraw-assets/fonts/A.woff2) format("woff2")`;
  const cdn = 'url(https://esm.sh/@excalidraw/excalidraw@0.18.1/dist/prod/fonts/A.woff2) format("woff2")';
  it('drops off-origin sources so the CSP is never asked about a CDN', () => {
    expect(ownOriginSources(`${local}, ${cdn}`)).toBe(local);
  });
  it('keeps relative and data sources', () => {
    expect(ownOriginSources(`${cdn}, url(/excalidraw-assets/fonts/A.woff2)`)).toBe('url(/excalidraw-assets/fonts/A.woff2)');
    expect(ownOriginSources(`${cdn}, url(data:font/woff2;base64,AAAA)`)).toBe('url(data:font/woff2;base64,AAAA)');
  });
  it('never returns an empty source list', () => {
    expect(ownOriginSources(cdn)).toBe(cdn);
  });
});
