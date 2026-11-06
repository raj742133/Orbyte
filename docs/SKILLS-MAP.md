# Installed skills → where Orbyte uses them

Skills are advisory. The blueprint wins on conflict (no Tailwind, Radix, shadcn or Framer Motion).

## Phase 1 (used)

| Skill | Use in Phase 1 |
|---|---|
| design-system | Three-layer tokens (`src/renderer/styles/tokens.css`); `validate-tokens.cjs` run on the styles: no violations |
| karpathy-guidelines, ponytail-review | Review of main/preload/shared code for bugs and needless complexity |
| security-audit | Focused review of the Electron boundary: window hardening, `app://` protocol, IPC, secrets, redaction |
| impeccable, emil-design-eng, ui-ux-pro-max, apple-design, design:accessibility-review | Shell critique: contrast, focus, the settings dialog, restraint |
| better-icons | Panel and toolbar icons, inlined as SVG (no icon font, no CDN) |
| engineering:testing-strategy | Mapping tests to gate items 1–12 |
| playwright (`@playwright/test` `_electron`) | E2E gate tests |
| break-ui | Worst-case data pass on the shell and settings panel. Fixtures are kept as `tests/e2e/worst-case.spec.ts` (demo/worst/one/empty × zoom 1x/2x at 720×480). Fixes are logged in `CHANGELOG-DECISIONS.md` |

## Later phases (planned)

| Skill | Phase / use |
|---|---|
| graphify | Codebase graph for the agent's repo context (indexing phase) |
| obscura | Preview-pane rendering and screenshot checks (preview phase) |
| animate, choreograph, animation-performance, find-/improve-/remove-animations, review-animations | Panel and diff transitions once real interactions exist (plain CSS/WAAPI, not Framer Motion) |
| claude-api | Provider adapter for Claude models (provider phase) |
| ponytail-audit, code-review, security-review | Each phase gate |
| engineering:architecture, engineering:documentation | ADRs in `docs/CHANGELOG-DECISIONS.md` |
| ask-sonner | Only if a toast library is approved as a dependency (needs a decision entry first) |

## Not applicable (and why)

| Skill | Reason |
|---|---|
| ui-styling | Built on Tailwind, shadcn and Radix, which the blueprint bans |
| animate-expo, mobile-native, write-swift | Desktop Electron app: no React Native, iOS or mobile web |
| banner-design, brand, design (logo/CIP), slides, pptx, docx, xlsx, pdf | Marketing and document output, not part of the IDE build |
| watch / claude-watch | Video analysis: no use in the build |
| baton, evermind | Session-handoff tools for the operator, not product code |
