// Provider marks for Claude Code and Antigravity.
//
// Official marks, downloaded 2026-12-08 with the user's approval and checked as plain SVG (no script, no event
// attributes, no external href, no foreignObject, no raster):
//   - Claude spark: https://claude.ai/favicon.svg (image/svg+xml, 2558 bytes, single #D97757 path, viewBox 0 0 248 248)
//   - Antigravity:  https://antigravity.google/favicon.svg (image/svg+xml, 5037 bytes, viewBox 0 0 136 136)
// Both are multi-colour brand marks, so their fills are kept. Changes from the originals: attributes converted to JSX;
// the Antigravity <style> block (OS prefers-color-scheme circle fill) is replaced by the .plogo-agy-bg class so the disc
// follows the app theme instead of the OS; its mask/filter ids are made unique per instance with useId().
import { useId } from 'react';
import type { Provider } from '../../shared/schemas/providers';

export type AgentKind = 'claude-code' | 'agent-cli';
export const AGENT_NAME: Record<AgentKind, string> = { 'claude-code': 'Claude Code', 'agent-cli': 'Antigravity' };
type Size = 'sm' | 'md' | 'lg';

export function agentKindOf(p: Pick<Provider, 'kind'> | null | undefined): AgentKind | null {
  return p?.kind === 'claude-code' || p?.kind === 'agent-cli' ? p.kind : null;
}

type LogoProps = { size?: Size; label?: string };

/** Shared accessibility props: role="img" + aria-label when labelled, otherwise decorative. */
function a11y(label?: string) {
  return { role: label ? 'img' : undefined, 'aria-label': label, 'aria-hidden': label ? undefined : true, focusable: 'false' as const };
}

// Source: https://claude.ai/favicon.svg (downloaded 2026-12-08)
export function ClaudeLogo({ size = 'md', label }: LogoProps) {
  return (
    <svg className="plogo" data-tone="claude" data-size={size} viewBox="0 0 248 248" fill="none" xmlns="http://www.w3.org/2000/svg" {...a11y(label)}>
      <path
        d="M52.4285 162.873L98.7844 136.879L99.5485 134.602L98.7844 133.334H96.4921L88.7237 132.862L62.2346 132.153L39.3113 131.207L17.0249 130.026L11.4214 128.844L6.2 121.873L6.7094 118.447L11.4214 115.257L18.171 115.847L33.0711 116.911L55.485 118.447L71.6586 119.392L95.728 121.873H99.5485L100.058 120.337L98.7844 119.392L97.7656 118.447L74.5877 102.732L49.4995 86.1905L36.3823 76.62L29.3779 71.7757L25.8121 67.2858L24.2839 57.3608L30.6515 50.2716L39.3113 50.8623L41.4763 51.4531L50.2636 58.1879L68.9842 72.7209L93.4357 90.6804L97.0015 93.6343L98.4374 92.6652L98.6571 91.9801L97.0015 89.2625L83.757 65.2772L69.621 40.8192L63.2534 30.6579L61.5978 24.632C60.9565 22.1032 60.579 20.0111 60.579 17.4246L67.8381 7.49965L71.9133 6.19995L81.7193 7.49965L85.7946 11.0443L91.9074 24.9865L101.714 46.8451L116.996 76.62L121.453 85.4816L123.873 93.6343L124.764 96.1155H126.292V94.6976L127.566 77.9197L129.858 57.3608L132.15 30.8942L132.915 23.4505L136.608 14.4708L143.994 9.62643L149.725 12.344L154.437 19.0788L153.8 23.4505L150.998 41.6463L145.522 70.1215L141.957 89.2625H143.994L146.414 86.7813L156.093 74.0206L172.266 53.698L179.398 45.6635L187.803 36.802L193.152 32.5484H203.34L210.726 43.6549L207.415 55.1159L196.972 68.3492L188.312 79.5739L175.896 96.2095L168.191 109.585L168.882 110.689L170.738 110.53L198.755 104.504L213.91 101.787L231.994 98.7149L240.144 102.496L241.036 106.395L237.852 114.311L218.495 119.037L195.826 123.645L162.07 131.592L161.696 131.893L162.137 132.547L177.36 133.925L183.855 134.279H199.774L229.447 136.524L237.215 141.605L241.8 147.867L241.036 152.711L229.065 158.737L213.019 154.956L175.45 145.977L162.587 142.787H160.805V143.85L171.502 154.366L191.242 172.089L215.82 195.011L217.094 200.682L213.91 205.172L210.599 204.699L188.949 188.394L180.544 181.069L161.696 165.118H160.422V166.772L164.752 173.152L187.803 207.771L188.949 218.405L187.294 221.832L181.308 223.959L174.813 222.777L161.187 203.754L147.305 182.486L136.098 163.345L134.745 164.2L128.075 235.42L125.019 239.082L117.887 241.8L111.902 237.31L108.718 229.984L111.902 215.452L115.722 196.547L118.779 181.541L121.58 162.873L123.291 156.636L123.14 156.219L121.773 156.449L107.699 175.752L86.304 204.699L69.3663 222.777L65.291 224.431L58.2867 220.768L58.9235 214.27L62.8713 208.48L86.304 178.705L100.44 160.155L109.551 149.507L109.462 147.967L108.959 147.924L46.6977 188.512L35.6182 189.93L30.7788 185.44L31.4156 178.115L33.7079 175.752L52.4285 162.873Z"
        fill="#D97757"
      />
    </svg>
  );
}

const AGY_PATH =
  'M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z';

// [x, y, width, height, stdDeviation] for filters f0..f9 of the original.
const AGY_FILTERS: [number, number, number, number, number][] = [
  [2.49348, -26.5423, 69.0899, 61.2525, 3.89034],
  [28.7524, -32.0333, 135.477, 134.313, 18.8078],
  [-62.2884, -21.9253, 142.637, 127.18, 15.9884],
  [-52.5697, -20.8346, 127.582, 127.452, 15.9884],
  [17.3619, 45.4646, 116.786, 118.715, 15.1937],
  [-7.44765, -60.4737, 125.303, 122.858, 13.7698],
  [-27.7086, 13.3597, 157.119, 162.029, 12.297],
  [50.4638, 16.981, 87.3973, 83.7738, 11.0036],
  [34.2604, -28.457, 116.701, 104.506, 9.29385],
  [-15.1522, -15.9493, 77.2941, 91.076, 11.5027],
];

// Source: https://antigravity.google/favicon.svg (downloaded 2026-12-08)
export function AntigravityLogo({ size = 'md', label }: LogoProps) {
  const uid = useId().replace(/:/g, '');
  const m = `agy-m-${uid}`;
  const f = (i: number) => `agy-f${i}-${uid}`;
  const fu = (i: number) => `url(#${f(i)})`;
  return (
    <svg className="plogo" data-tone="agy" data-size={size} viewBox="0 0 136 136" fill="none" xmlns="http://www.w3.org/2000/svg" {...a11y(label)}>
      <circle className="plogo-agy-bg" cx="68" cy="68" r="65" fill="#FFFFFF" />
      <g transform="translate(12 10)">
        <path d={AGY_PATH} fill="#3186FF" />
        <mask id={m} style={{ maskType: 'alpha' }} maskUnits="userSpaceOnUse" x="13" y="18" width="85" height="78">
          <path d={AGY_PATH} fill="black" />
        </mask>
        <g mask={`url(#${m})`}>
          <g filter={fu(0)}>
            <ellipse cx="22.7873" cy="26.8098" rx="22.7873" ry="26.8098" transform="matrix(-0.112784 0.99362 -0.99362 -0.112781 66.2473 -15.5344)" fill="#FFE432" />
          </g>
          <g filter={fu(1)}>
            <ellipse cx="96.491" cy="35.1231" rx="29.5007" ry="30.1492" transform="rotate(76.9243 96.491 35.1231)" fill="#FC413D" />
          </g>
          <g filter={fu(2)}>
            <ellipse cx="9.02988" cy="41.6647" rx="30.832" ry="39.9417" transform="rotate(74.1257 9.02988 41.6647)" fill="#00B95C" />
          </g>
          <g filter={fu(3)}>
            <ellipse cx="11.2212" cy="42.8915" rx="30.22" ry="33.2695" transform="rotate(45.6065 11.2212 42.8915)" fill="#00B95C" />
          </g>
          <g filter={fu(4)}>
            <ellipse cx="75.7546" cy="104.822" rx="29.0177" ry="27.943" transform="rotate(76.9243 75.7546 104.822)" fill="#3186FF" />
          </g>
          <g filter={fu(5)}>
            <ellipse cx="33.5661" cy="35.4043" rx="33.5661" ry="35.4043" transform="matrix(-0.409539 0.912293 -0.912294 -0.409537 101.25 -15.1674)" fill="#FBBC04" />
          </g>
          <g filter={fu(6)}>
            <path d="M2.56802 149.695C-15.8116 142.48 15.5987 83.1163 23.4093 63.2203C31.22 43.3244 52.4514 33.0447 70.831 40.26C89.2107 47.4753 110.996 87.2162 103.185 107.112C95.3742 127.008 20.9477 156.91 2.56802 149.695Z" fill="#3186FF" />
          </g>
          <g filter={fu(7)}>
            <path d="M113.934 75.8079C109.013 81.5509 96.1724 78.6224 85.253 69.2667C74.3335 59.911 69.4704 47.6711 74.391 41.928C79.3116 36.185 92.1525 39.1136 103.072 48.4692C113.991 57.8249 118.855 70.0648 113.934 75.8079Z" fill="#749BFF" />
          </g>
          <g filter={fu(8)}>
            <ellipse cx="92.611" cy="23.7962" rx="44.2411" ry="27.5016" transform="rotate(34.0763 92.611 23.7962)" fill="#FC413D" />
          </g>
          <g filter={fu(9)}>
            <ellipse cx="23.4949" cy="29.5887" rx="23.7071" ry="13.7869" transform="rotate(112.516 23.4949 29.5887)" fill="#FFEE48" />
          </g>
        </g>
      </g>
      <defs>
        {AGY_FILTERS.map(([x, y, w, h, sd], i) => (
          <filter key={i} id={f(i)} x={x} y={y} width={w} height={h} filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB">
            <feGaussianBlur stdDeviation={sd} />
          </filter>
        ))}
      </defs>
    </svg>
  );
}

/** Logo for a provider kind; other kinds get no mark. */
export function ProviderLogo({ kind, size, label }: { kind: string | null | undefined; size?: Size; label?: string }) {
  if (kind === 'claude-code') return <ClaudeLogo size={size} label={label} />;
  if (kind === 'agent-cli') return <AntigravityLogo size={size} label={label} />;
  return null;
}
