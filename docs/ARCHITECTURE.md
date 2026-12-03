# Architecture

Derived from [Orbyte_BUILD_BLUEPRINT.md](../Orbyte_BUILD_BLUEPRINT.md) §1–§14. Where this document and the blueprint disagree, the blueprint wins. This document adds module boundaries and data flow. It does not add new requirements.

## 1. Process model
```text
┌──────────────────────── Main process (trusted, Node) ────────────────────────┐
│ ipc/router ── zod validate ── authz/policy ── services                        │
│   services: persistence(node:sqlite) · secrets(safeStorage async) · settings  │
│             workspace/fs(P2) · git(P2) · pty supervisor(P2) · providers(P3)   │
│             agent runtime + patch engine + recorder(P4) · preview(P6) · cli(P7)│
└───────────────▲──────────────────────────────────────────────▲───────────────┘
                │ contextBridge (typed, narrow)                │ CDP (P6)
┌───────────────┴──────────┐                     ┌─────────────┴──────────────┐
│ Preload (sandboxed)      │                     │ Preview WebContentsView    │
│ exposes window.orbyte.*  │                     │ own partition, NO preload, │
│ no raw ipcRenderer       │                     │ nodeIntegration off        │
└───────────────▲──────────┘                     └────────────────────────────┘
┌───────────────┴──────────────────────────────────────────────────────────────┐
│ Renderer (untrusted UI): React + Zustand + Monaco(P2) + xterm(P2); strict CSP │
└──────────────────────────────────────────────────────────────────────────────┘
```

## 2. Source layout
```text
src/
  shared/      # zod schemas + inferred types + IPC channel contract. No Node and no DOM imports.
  main/        # app lifecycle, window factory, ipc router, services/*
  preload/     # contextBridge API built from the shared IPC contract
  renderer/    # React app, design tokens (native CSS), stores
tests/{unit,integration,security,e2e,fixtures}/
```
- `shared/` is the only module imported on both sides.
- `renderer/` never imports `main/`. A lint rule and a test check this (`tests/security/import-boundaries`).

## 3. IPC contract
- Each channel lives in one table in `shared/ipc/contract.ts`. An entry is `{ channel, request: ZodSchema, response: ZodSchema, permission }`.
- Only `invoke` / `handle` (request/response) are allowed. Events go main→renderer on named, allowlisted channels.
- The main router:
  1. rejects unknown channels;
  2. checks that the `event.senderFrame` origin is the app's own origin;
  3. `safeParse`s the request;
  4. applies the permission policy;
  5. calls the service;
  6. validates the response before returning it.
- Errors come back as `{ ok:false, code, message }` with redacted text. Stack traces never cross the boundary.
- Payload size is capped per channel (default 1 MiB) before parsing.

## 4. Window security baseline (Phase 1)
- `BrowserWindow` settings: `contextIsolation:true`, `nodeIntegration:false`, `sandbox:true`, `webSecurity:true`, `allowRunningInsecureContent:false`, and a preload path that is absolute and comes from the app bundle.
- The renderer loads from a custom `app://` protocol in production and the Vite dev server in development. Navigation is restricted to that origin. The one exception is the user-directed Browser tab (`src/main/browser.ts`): sandboxed web views with no preload in a separate persistent partition, kept out of this allow-list by the `creating` flag (see docs/CHANGELOG-DECISIONS.md, 2026-12-03).
- `setWindowOpenHandler` returns deny. A `will-navigate` guard and `setPermissionRequestHandler` deny everything by default.
- CSP (production): see `src/main/protocol.ts` (source of truth). Key points: `script-src 'self'`; `style-src 'self' 'unsafe-inline'` (Monaco injects styles); `worker-src 'self'` (no `blob:`, verified in Phase 2); `object-src 'none'`; `form-action 'none'`; `frame-ancestors 'none'`.
- In dev mode the CSP is relaxed only for responses from a loopback Vite origin, and that relaxation never ships.
- Electron fuses are set at package time (Phase 10): RunAsNode off, NodeOptions off, NodeCliInspect off, and ASAR integrity on.

## 5. Persistence
- `node:sqlite` `DatabaseSync` runs in the main process. It uses WAL mode and a `schema_migrations` table.
- Migrations are ordered SQL files applied in a single transaction each. A failed migration rolls back and leaves the app read-only, showing an error with a backup path.
- Before any migration, the DB file is copied to `backups/`, keeping the last 5. Deleting a secret also removes its row from these copies (`scrubBackups`).
- The startup health check opens the DB read-only first; `secure_delete` is on.
- Phase 1 tables: `schema_migrations`, `settings(key, value_json, updated_at)`, `secret_refs(id, label, provider_id, ciphertext_b64, created_at)`.
- Task, event, artifact and checkpoint tables arrive in Phase 4.
- Sync SQLite calls block the main thread, so queries stay small and indexed. Moving the DB to a utility process is a Phase 10 option if p95 suffers. That would be a documented change.

## 6. Secrets
- Secrets are encrypted with the async `safeStorage` API.
- Only ciphertext plus an opaque `secretRef` is persisted. The renderer only ever sees `secretRef` and a label.
- If encryption is unavailable, Orbyte refuses to store the secret and explains why. There is no plaintext fallback.
- **Threat limits** (disclosed in the UI): this is DPAPI user-scope encryption. Any process running as the same Windows user can decrypt it. It is not Windows Credential Manager.

## 7. Build tooling decision
- **electron-vite 6** builds main, preload and renderer from one config.
- Rationale: it removes hand-written multi-target Vite config and the dev-server and Electron restart wiring.
- Impact: one extra dev dependency, with its `vite` peer pinned to the same version.
- Alternative: plain Vite with three configs plus a custom watcher script. This is a reversible decision.
- **TypeScript 7** is used only for `tsc --noEmit`. If a needed tool requires the TS JS API, fall back to 6.0.3 through change control.

## 8. Design system (Phase 1)
- Native CSS custom properties in three layers:
  - primitive: palette and scale;
  - semantic: `--surface-*`, `--text-*`, `--border-*`, `--focus-ring`, `--status-{success,warning,danger,info}`, `--diff-*`;
  - accent: `--accent-*`, chosen from Blue, Red, Green, Purple, Amber, Pink, Teal or Mono.
- The accent never overrides status, diff or syntax tokens.
- Theme is Dark, Light or System, via `nativeTheme` plus `prefers-color-scheme`.
- Supports `prefers-reduced-motion`. The focus ring is always visible (`:focus-visible`), and contrast meets WCAG AA, checked in tests.
- There are no gradients, glass or glow effects, and no Tailwind, Radix or Framer Motion.

## 9. Lifecycle of later systems (summary only; the blueprint owns details)
Route (P3) → Execute (P4/5, P7) / Coordinate (P9) → Record (P4) → Verify (P6). Flight Recorder events are versioned and redacted **before** they're persisted.
