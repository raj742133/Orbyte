# UI baseline (before the UI revamp)

Measured 2026-11-12 on branch `review-risks` at `0de0b7c` plus the U0 tests, built app (`npm run build`), Windows 11, throwaway profile. Limits for U2 and U9 come from `ORBYTE_UI_REVAMP_PLAN.md` section 5.

## Start-up ("Started in N ms", status bar, 5 cold starts)

458, 347, 357, 340, 342 ms. Median **347 ms**. Limit after the revamp: 382 ms (median + 10%).

## Process memory after 30 s idle (`app.getAppMetrics()`, KB)

| Process | Working set | Private |
|---|---|---|
| Browser | 116,076 | 79,532 |
| GPU | 146,036 | 203,716 |
| Utility | 51,024 | 11,924 |
| Tab (renderer) | 151,144 | 91,228 |

Renderer + GPU working set: 297,180 KB (about 290 MB). Limit: baseline + 15 MB.

## Blurred surfaces

Default view: **4** elements with a computed backdrop-filter (`tests/e2e/glass-perf.spec.ts`); no blurred ancestor of the editor or terminal host. U2 tightens this to 0.

## Screenshots

`docs/ui-baseline/base-light-{Explorer,Editor,Assistant,Terminal,Preview}.png`, light theme, default window size.

Not captured: dark-theme screenshots (the scratch script did not switch theme). Capture them with the settings radio named `dark` before U2 if a dark comparison is needed.

---

# U9 results (final audit)

Measured on the same machine. The machine is slower now than when the baseline was taken, so the baseline commit was re-measured here as well.

| Check | Baseline | U9 | Limit | Result |
|---|---|---|---|---|
| Started in, median | 347 ms (original), 399 ms (baseline commit re-measured today) | 399 / 404 ms (two runs) | 382 ms on original numbers | No regression against the same-machine baseline; over the original number only because the machine is slower |
| Renderer + GPU working set, 30 s idle | 297,180 KB | 310,396 KB (+13.2 MB) | +15 MB | Within limit |
| Blurred elements, default view | 4 | 0 | 0 | Pass |
| Blurred elements, overlays open | n/a | at most 3 | 3 | Pass |
| New assets or dependencies | n/a | none | none | Pass |

## Accessibility

- Contrast: 240 checks (2 themes x 8 accents x 15 token pairs) pass. Fixed `--accent-amber` (light) and `--accent-purple` (dark) in `tokens.css`.
- Forced colors: every L3 overlay gets a real `1px solid CanvasText` border and no backdrop-filter. The media rules now use `:root[data-glass] :is(...)` so they beat the `[data-glass='full']` rules.
- Reduced motion: transitions are off under `prefers-reduced-motion` (checked in Playwright).
- Reduced transparency: the CSS rule is in place, but Playwright cannot emulate it, so it is **not verified in a running app**.
- Focus order checked on the shell; 8 terminal tabs open without breaking the toolbar.

## Break-ui findings

- Fixed: terminal toolbar clipped at 720 px wide. Labels now hide below 520 px container width (icons stay, names stay for screen readers).
- Known: with 8 tabs at 720 px wide the tab strip shows about 56 px per tab and scrolls. Active-tab scroll-into-view was not checked.
- Not tested: 200-character chat titles, 200% zoom, Running state chip, populated skill cards.

## Screenshots

`docs/ui-after/after-{light,dark}-{Explorer,Editor,Assistant,Terminal,Preview,Skills}.png`. Dark "before" screenshots do not exist (see above).
