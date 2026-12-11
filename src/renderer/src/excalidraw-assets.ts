// Imported before Excalidraw so its fonts are looked up in the app itself (/excalidraw-assets/fonts, emitted by the build) instead of a CDN.
// ES module imports run in order, so this has to be its own module rather than a statement inside ExcalidrawEditor.
(window as unknown as { EXCALIDRAW_ASSET_PATH?: string }).EXCALIDRAW_ASSET_PATH = new URL('/excalidraw-assets/', window.location.href).href;

// Excalidraw always appends an esm.sh URL after the local one in each font's `src`. The CSP (font-src 'self') blocks it and logs a violation
// for every font, so drop any source that is not this origin. The CSP is not loosened; the fonts come from the app itself.
const NativeFontFace = window.FontFace;
const own = (part: string): boolean => {
  const m = /url\(\s*["']?([^"')\s]+)/.exec(part);
  if (!m) return true;
  try {
    return new URL(m[1]!, window.location.href).origin === window.location.origin || m[1]!.startsWith('data:');
  } catch {
    return true;
  }
};
export function ownOriginSources(source: string): string {
  const kept = source.split(/,\s*(?=url\()/).filter(own);
  return kept.length ? kept.join(', ') : source;
}
if (NativeFontFace && !(NativeFontFace as unknown as { __orbyte?: boolean }).__orbyte) {
  class OwnOriginFontFace extends NativeFontFace {
    static __orbyte = true;
    constructor(family: string, source: ConstructorParameters<typeof FontFace>[1], descriptors?: FontFaceDescriptors) {
      super(family, typeof source === 'string' ? ownOriginSources(source) : source, descriptors);
    }
  }
  window.FontFace = OwnOriginFontFace as unknown as typeof FontFace;
}
