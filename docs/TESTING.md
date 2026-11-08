# Testing Strategy

Derived from blueprint §16–§17. Each phase runs its own tests plus regressions in the areas it touches. The full suite runs at milestone and release gates. Tests for features that don't exist yet are never required.

## Layers
| Layer | Tool | Location | Runs |
|---|---|---|---|
| Unit (pure logic, schemas, policy) | Vitest (node env) | `tests/unit` | every change |
| Renderer components | Vitest + RTL (jsdom) | `tests/unit/renderer` | every change |
| Integration (main services with real `node:sqlite`, temp dirs) | Vitest | `tests/integration` | every change |
| Security (traversal, IPC fuzz, CSP, redaction, boundaries) | Vitest | `tests/security` | every change, for the implemented scope |
| E2E smoke (real Electron launch) | Playwright `_electron` (**experimental**) | `tests/e2e` | phase gates |

## Rules
- CI is offline and deterministic: mock Gradio servers, fake CLIs, no live providers. Live provider tests are opt-in (`ORBYTE_LIVE=1`) and budgeted.
- A test result is reported only after it has run and its output has been read. Phase reports quote the exact commands and the pass/fail counts.
- Verification states are used here as in Proof Mode: `passed`, `failed`, `skipped` (deliberate, with a reason) and `unverified`.
- Fixtures live in `tests/fixtures` and are treated as untrusted input.
- Integration tests run `node:sqlite` under plain Node 24. The Electron runtime path is confirmed by the E2E smoke test.

## Phase 1 gate tests (the only ones required now)
1. **Launch:** the packaged-dev app starts, the main window loads, and the title and workbench shell render (E2E).
2. **Renderer isolation:** in the renderer, `typeof require`, `typeof process` and `typeof module` are all `undefined`; `window.orbyte` exposes only the contract keys (E2E).
3. **Window options:** the factory produces `contextIsolation`, `sandbox`, `!nodeIntegration` and `webSecurity` (unit).
4. **Navigation and popups:** `window.open` is denied and navigation to another origin is blocked (E2E).
5. **CSP:** the production CSP header or meta is present, and inline script execution is blocked (E2E).
6. **IPC:**
   - unknown channel → rejected;
   - malformed payload → `{ok:false, code:"VALIDATION"}`;
   - oversized payload → rejected;
   - fuzzed payloads never throw past the router (unit + security).
7. **Migrations:** fresh DB → latest version; re-run is idempotent; a failing migration rolls back and leaves a backup; a corrupt DB → safe mode (integration).
8. **Settings:** round-trip through IPC with schema validation; invalid values are rejected (integration).
9. **Secrets:**
   - encrypt/decrypt round-trip through the async safeStorage API (E2E, real Electron);
   - plaintext is never in the DB file (integration, grep of the DB bytes);
   - the renderer only receives refs.
10. **Redaction core:** a seeded secret doesn't appear in logs or IPC errors (unit).
11. **Themes:**
    - Dark/Light/System switch;
    - the accent does not change status or diff tokens;
    - token contrast ≥ 4.5:1 for body text (unit over the token table);
    - `:focus-visible` ring present (RTL), and visible in the real app (E2E #10).
    - Sender check at runtime: a second window with the same origin and preload gets `FORBIDDEN_ORIGIN` (E2E #11).
    - Secret save/delete needs the main-process dialog; declining returns `PERMISSION_DENIED` (integration + E2E #9).
12. **Import boundaries:** `renderer/` never imports `main/` (security).

## Phase 2 gate tests
1. **Fixture edit and save:** open a temp Git fixture, edit `src/hello.ts` in Monaco, Ctrl+S; the dirty marker clears and the bytes on disk match (E2E `workspace.spec.ts`).
2. **Save conflict:** a stale `expectedHash` returns `CONFLICT` and leaves the file unchanged; a parent swapped for a junction mid-save aborts (unit).
3. **Git:** status badge shows `M` and the diff contains the added line (E2E); repo-configured fsmonitor, external diff and textconv don't run (integration).
4. **Path security:** `..`, absolute paths, device names, ADS, UNC and escaping junctions are refused for read, write and list, and the outside file is unchanged (security + E2E through the real bridge). An 8.3 short-name path is tested on Windows (`tests/security/path-policy.test.ts`), as are writes under `.git/` (refused).
5. **Terminal:** (also: registered secret split across a 250 ms gap is redacted; Kill vs a process that keeps spawning leaves no survivors; save keeps an explicit ACL) echo round-trips; Kill leaves the shell pid dead with zero survivors; closing the app kills a running shell (E2E).
6. **Phase 1 regressions:** the Phase 1 suite still passes, including the CSP test updated for `style-src 'unsafe-inline'`.

## Phase 3 gate tests (offline only)
1. **Router** (`tests/unit/router.test.ts`): classification, privacy/billing/latency/capability filters, `unknown` never satisfies a requirement, manual override cannot cross privacy or billing, deterministic ordering, every exclusion has a reason.
2. **Gradio connector** (`tests/unit/gradio.test.ts`, fake client): endpoint discovery, auth and quota stop with no retry, queue-full and cold-start retry within bounds and budget, no retry of a started job, timeout, abort and best-effort cancel, token absent from errors, jitter bounds.
3. **Registry and IPC** (`tests/integration/providers.test.ts`, real `node:sqlite`): defaults all `unknown`, secret reference must exist, corrupt capabilities fall back to `unknown`, safe mode, handler routing.
4. **Not covered (no live approval):** real `@gradio/client`, real error shapes, ZeroGPU quota behaviour.

## Commands (defined in Phase 1)
`npm run typecheck` · `npm test` (unit, integration, security) · `npm run test:e2e` · `npm run build`
