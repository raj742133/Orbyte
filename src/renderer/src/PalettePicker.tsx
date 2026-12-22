// Colour theme cards: a tiny window drawn in each palette's own colours, in the light or dark mode now in use.
import { useSyncExternalStore } from 'react';
import type { Settings } from '../../shared/schemas/app';
import { getPalette, PALETTES, setPalette, subscribePalette } from './appearance';
import { resolveTheme } from './theme';

export function PalettePicker({ name, theme }: { name: string; theme: Settings['theme'] }) {
  const current = useSyncExternalStore(subscribePalette, getPalette);
  const mode = resolveTheme(theme, window.matchMedia?.('(prefers-color-scheme: dark)')?.matches ?? true);
  return (
    <div className="palettes">
      {PALETTES.map((p) => (
        <label key={p.id} className="palette-card">
          <input type="radio" name={name} value={p.id} checked={current === p.id} onChange={() => setPalette(p.id)} />
          <span className="palette-art" data-palette={p.id} data-theme={mode} aria-hidden="true">
            <span className="pa-side"><i /><i /><i /></span>
            <span className="pa-code">
              <i className="k" /><i className="s" /><i className="n" /><i className="t" /><i className="c" />
            </span>
            <span className="pa-dots"><i /><i /><i /><i /></span>
          </span>
          <span className="palette-name">{p.label}</span>
        </label>
      ))}
    </div>
  );
}
