// Extension icons, drawn for Orbyte: a rounded tile in the extension's colour with a white line glyph for what it does.
// They are original shapes, not the products' logos. Decorative: every icon sits next to the extension's name.
import type { ReactNode } from 'react';
import type { ExtensionId } from '../../shared/extensions';

type Def = { color: string; glyph: ReactNode };
const T = (x: number, y: number, text: string, size = 7.5) => (
  <text x={x} y={y} fontSize={size} fontWeight={800} fontFamily="ui-sans-serif, system-ui, sans-serif" textAnchor="middle" fill="#fff" stroke="none">
    {text}
  </text>
);

const DEFS: Record<ExtensionId, Def> = {
  // Formatting: ragged lines snapped into even, aligned rows.
  prettier: { color: '#c0469b', glyph: <path d="M6 7h8M6 10h12M6 13h6M6 16h10M17 7h1M15 13h3" /> },
  // Lint: a shield with a check.
  eslint: { color: '#4b32c3', glyph: <><path d="M12 4.5 18 7v4.5c0 3.6-2.6 6.4-6 7.5-3.4-1.1-6-3.9-6-7.5V7Z" /><path d="m9.3 12 1.9 1.9 3.6-3.8" /></> },
  // Snippets: a tag with a spark.
  reactSnippets: { color: '#0e8fb0', glyph: <><path d="m9 8-4 4 4 4M15 8l4 4-4 4" /><path d="M12 6.5v2M12 15.5v2M10.5 12h3" /></> },
  // Tailwind: two flowing waves.
  tailwind: { color: '#0b9fc7', glyph: <path d="M5 11c1.5-2.6 3.3-3.4 5.2-2.3 1.4.8 2 2.1 3.6 2.3 1.9.2 3.3-.8 4.2-2.3M5 16c1.5-2.6 3.3-3.4 5.2-2.3 1.4.8 2 2.1 3.6 2.3 1.9.2 3.3-.8 4.2-2.3" /> },
  // REST client: a bolt between two endpoints.
  restClient: { color: '#7a3ff2', glyph: <><circle cx="6.5" cy="12" r="1.6" /><circle cx="17.5" cy="12" r="1.6" /><path d="m12.8 7-2.6 5h3.6l-2.6 5" /></> },
  // Auto Rename Tag: an opening and closing tag linked.
  autoRenameTag: { color: '#d9480f', glyph: <><path d="m8.5 8-3.5 4 3.5 4M15.5 8l3.5 4-3.5 4" /><path d="M10 14.5c1.3 1 2.7 1 4 0M14 9.5c-1.3-1-2.7-1-4 0" /></> },
  // Path IntelliSense: a folder with a path arrow.
  pathIntellisense: { color: '#2f7d4f', glyph: <><path d="M5 8.5V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-6a1 1 0 0 0-1-1h-5.5L11 7.2H6a1 1 0 0 0-1 1.3Z" /><path d="M9 13h5.5M12.5 11l2 2-2 2" /></> },
  // Flutter: a fluttering chevron of two slats.
  flutter: { color: '#1f6fd1', glyph: <path d="M14.5 5 7 12.5l2.4 2.4L19 5.3M14.5 13.2 10.6 17l3.9 3.8H19l-3.9-3.8 3.9-3.8Z" /> },
  // Dart: a dart arrow.
  dart: { color: '#0a7ea4', glyph: <><path d="M6 18 16.5 7.5" /><path d="M13 6.5h4.5V11" /><path d="M6 14.5V18h3.5" /></> },
  // React Native: an orbit around a phone.
  reactNative: { color: '#087ea4', glyph: <><rect x="9.2" y="6" width="5.6" height="12" rx="1.2" /><ellipse cx="12" cy="12" rx="8" ry="3.2" /></> },
  // Expo: a triangle play/launch mark.
  expo: { color: '#3b3b4f', glyph: <><path d="M12 5.5 18.5 17h-13Z" /><path d="M9.3 13.5h5.4" /></> },
  // Docker: stacked containers on a hull.
  docker: { color: '#1d63ed', glyph: <><path d="M4.5 13h15c-.6 3.2-3.6 5.5-7.6 5.5-3.6 0-6.4-2-7.4-5.5Z" /><path d="M7 10.5h2.5V13M9.5 10.5H12V13M12 10.5h2.5V13M9.5 8H12v2.5" /></> },
  // Python: angle brackets around a "py" monogram.
  python: { color: '#3572a5', glyph: T(12, 15.3, 'Py', 8.5) },
  // Pylance: a type-check magnifier.
  pylance: { color: '#1b6e5a', glyph: <><circle cx="10.5" cy="10.5" r="4.5" /><path d="m14 14 4.5 4.5" /><path d="m8.6 10.6 1.3 1.3 2.4-2.6" /></> },
  // Jupyter: a notebook with cells.
  jupyter: { color: '#e46e2e', glyph: <><rect x="6" y="4.5" width="12" height="15" rx="1.5" /><path d="M9 8.5h6M9 12h6M9 15.5h3.5" /></> },
  // Copilot (AI suggestion): a cursor with ghost text and a spark.
  copilot: { color: '#343b46', glyph: <><path d="M8 7v10" /><path d="M10.5 12h6.5" strokeDasharray="1.6 1.6" /><path d="m16.5 5.5.5 1.4 1.4.5-1.4.5-.5 1.4-.5-1.4-1.4-.5 1.4-.5Z" /></> },
  // Continue: a chat bubble with a forward arrow.
  continue: { color: '#2e3a4f', glyph: <><path d="M5.5 7.5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H11l-3.5 3v-3h0a2 2 0 0 1-2-2Z" /><path d="m11 8.5 2.5 2-2.5 2" /></> },
  // Cline: a robot head (an agent).
  cline: { color: '#3d4b63', glyph: <><rect x="6" y="8.5" width="12" height="9" rx="2.5" /><path d="M12 8.5V6M12 5.2v.1" /><path d="M9.6 12.5v1.2M14.4 12.5v1.2" /></> },
  // GitLens: an eye over a commit line.
  gitlens: { color: '#2f8f83', glyph: <><path d="M4.5 12c2-3.3 4.5-5 7.5-5s5.5 1.7 7.5 5c-2 3.3-4.5 5-7.5 5s-5.5-1.7-7.5-5Z" /><circle cx="12" cy="12" r="2.2" /></> },
  // Git Graph: branching commits.
  gitGraph: { color: '#b84d22', glyph: <><circle cx="8" cy="6.5" r="1.6" /><circle cx="8" cy="17.5" r="1.6" /><circle cx="16" cy="9.5" r="1.6" /><path d="M8 8.1v7.8M16 11.1c0 3-3 3.6-6.6 5.4" /></> },
  // Error Lens: a lens over a warning line.
  errorLens: { color: '#c42b2b', glyph: <><path d="M5 9h7M5 13h4M5 17h9" /><circle cx="16" cy="11" r="3.2" /><path d="M16 9.6v1.6M16 12.4v.1" /></> },
  // Playwright tests: two masks become a pass/fail pair.
  playwrightTests: { color: '#2d7d46', glyph: <><circle cx="9.5" cy="12" r="4.5" /><circle cx="14.5" cy="12" r="4.5" /><path d="m7.8 12 1.3 1.3 2-2.2M13.2 10.8l2.6 2.6M15.8 10.8l-2.6 2.6" /></> },
  // SQLTools: a database cylinder.
  sqltools: { color: '#5b5f97', glyph: <><ellipse cx="12" cy="7" rx="6" ry="2.3" /><path d="M6 7v10c0 1.3 2.7 2.3 6 2.3s6-1 6-2.3V7M6 12c0 1.3 2.7 2.3 6 2.3s6-1 6-2.3" /></> },
  // Viewers: a sheet grid, slides, a page and a picture.
  excel: { color: '#1f7a46', glyph: <><rect x="5.5" y="5.5" width="13" height="13" rx="1.5" /><path d="M5.5 10h13M5.5 14.3h13M10 5.5v13" /></> },
  powerpoint: { color: '#c4471f', glyph: <><rect x="4.5" y="6" width="15" height="10" rx="1.5" /><path d="M12 16v3M9 19h6" /><path d="M8 13l2.2-2.4 2 1.6 3.3-3.4" /></> },
  word: { color: '#2b5fb4', glyph: <><path d="M7 4.5h7l3.5 3.5v11.5H7Z" /><path d="M9.5 11h5.5M9.5 14h5.5M9.5 17h3.5" /></> },
  images: { color: '#a3399b', glyph: <><rect x="5" y="6" width="14" height="12" rx="1.6" /><circle cx="9.3" cy="10" r="1.4" /><path d="m5.5 16.5 4.3-4 3 2.6 2.4-2 3.3 3" /></> },
};

export function ExtIcon({ id, size = 36 }: { id: ExtensionId; size?: number }) {
  const d = DEFS[id];
  return (
    <svg className="ext-icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <rect width="24" height="24" rx="6" fill={d.color} />
      <rect width="24" height="12" rx="6" fill="#fff" opacity=".08" />
      <g fill="none" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        {d.glyph}
      </g>
    </svg>
  );
}
