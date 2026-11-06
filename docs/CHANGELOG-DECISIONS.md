# Decisions log

Each entry records what changed, why, and its impact. The blueprint is the spec; this file records deviations and choices it leaves open.

## Phase 1 (2026-11-06)

### Dependencies
| Package | Version | Why | Impact |
|---|---|---|---|
| electron | 45.1.0 | Runtime per blueprint | Its binary download needs a postinstall. npm 11.16 blocks install scripts by default, so `"allowScripts": {"electron@45.1.0": true}` allows only that one package. A fresh clone may still need `node node_modules/electron/install.js` if scripts were skipped |
| react, react-dom | 19.3.1 | Renderer UI per blueprint | — |
| zod | 4.6.7 | IPC and argument validation (CLAUDE.md rule 6) | All IPC payloads are parsed in main before use |
| zustand | 5.0.16 | Small renderer store, no providers | Store created per window with the API injected, so tests can pass a fake API |
| electron-vite, vite, @vitejs/plugin-react | 6.0.0 / 8.3.5 / 6.1.2 | Single build for main, preload and renderer | — |
| vitest, jsdom, @testing-library/react, @testing-library/dom | 5.0.5 / 30.1.3 / 16.3.3 / 10.4.2 | Unit, integration, security and renderer tests | `@testing-library/jest-dom` is not used: plain `expect` assertions cover what we need, saving one dependency and its global matcher setup |
| @playwright/test | 1.64.1 | E2E against the built app via `_electron` | No browser downloads needed; it drives the Electron binary |
| typescript | 7.0.2 | Type checking | Three projects: node (main, preload, shared, tests), web (renderer), e2e (Node plus the DOM, because `page.evaluate` bodies run in the page) |

Persistence uses `node:sqlite` (built into Electron 45's Node), not better-sqlite3, so there is no native module to rebuild.

### Build and runtime
- **Preload is built as CommonJS (`out/preload/index.cjs`), and `"type": "module"` was removed from package.json.** A sandboxed preload can't load ESM. Impact: the config files are ESM-in-CJS, and Vite prints a harmless `configLoader: 'native'` warning.
- **The production renderer is served from the `app://orbyte` custom protocol, with CSP sent as a response header.** It isn't loaded from `file://` or a meta tag, so a header CSP can't be removed by page content and path traversal is checked in one handler. E2E #5 verifies this: inline script is blocked and `fetch` to the network is blocked.
- **`ORBYTE_USER_DATA_DIR` overrides `app.getPath('userData')` (`src/main/index.ts:21`).** E2E needs an isolated profile per test. It is ignored when `app.isPackaged`, so it only works for `electron .` runs.
- **`startupMs` falls back to the time of the first `app:getInfo`.** The renderer asks for it before `ready-to-show` fires, so the real app never showed "Started in N ms". Found by ponytail-review; E2E #1 now asserts it.
- **The renderer store has a `loaded` flag.** A failed or rejected `getInfo` shows "Unknown version" instead of "Loading…" forever.
- **The secret redactor keeps registered secret values in main-process memory** so it can scrub them from logs and errors. Values are registered only on store and reveal, so a secret stored in an earlier run isn't redacted until it is revealed again. SECURITY.md P2-7 used to say "stored as hashes" and has been updated to match the code. Hashing would cost a hash per window of every logged string, for no gain against a same-user memory reader (A4), who can already read the decrypted value.

### UI
- **Icons:** better-icons (installed globally, Iconify API approved by the user) was used to pick Lucide icons. The SVG paths are inlined in `src/renderer/src/icons.tsx`, so there is no icon font, CDN or runtime fetch, and the CSP stays `img-src 'self'`.
- **Focus colour:** the focus ring got its own token, with ≥3:1 contrast against both themes, instead of reusing the accent. Some accents, such as amber on light, fell below 3:1.
- **Radio z-index:** `.option input` gets `z-index: 1`. The visible `<span>` was painting over the transparent radio, so clicks and the `:hover` state hit the span. Keyboard use was unaffected.
- **break-ui layout fixes**, found with the worst-case fixtures in `tests/e2e/worst-case.spec.ts`:
  - **Status bar:** wraps instead of squeezing. The safe-mode reason ellipsizes with a `title` and keeps at least 12ch. The version and startup time never shrink.
  - **Missing data:** an empty version shows "Unknown version", and a safe-mode reason that is empty or null shows "unknown cause".
  - **Settings panel:** its width and height are capped to the viewport, and it scrolls internally.
  - **Errors:** error text wraps long paths (`overflow-wrap: anywhere`). An empty IPC error message falls back to "Settings could not be saved."
  - **Narrow windows:** at ≤600px CSS width (200% zoom of the 720×480 minimum window), the workbench becomes a single scrolling column.
- **Renderer bundle:** 745 kB (Vite production build, single chunk). It isn't split yet, and Phase 1 has no budget for it. Revisit when Monaco and xterm arrive.
