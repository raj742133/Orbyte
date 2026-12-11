# Implementation Plan (Gate B) and Spec Lock (Gate D)

The phase list, order and exit gates come **unchanged** from blueprint §16. This file adds dependencies, the Phase 1 work breakdown, deferred decisions and change control. It does not define a second roadmap.

## 1. Phase dependency map
```text
P0 → P1 → P2 → P3 → P4 → P5 → P6 → P7 → P8 → P9 → P10
          │          │     └────────────┬──────┘
          │          └─ P4 needs P3 router + P2 fs/pty
          └─ every phase depends on P1 contracts, IPC router, persistence, redactor
P6 Proof Mode needs P4 recorder; P7 needs P4 approvals + P2 git worktrees;
P9 needs P5 budgets + P4 recovery + P6 proof.
```

## 2. Module ownership by phase
| Phase | New modules |
|---|---|
| 1 | `shared/{schemas,ipc}`, `main/{app,window,ipc,persistence,secrets,settings,redact}`, `preload/`, `renderer/{shell,theme,stores}` |
| 2 | `main/{workspace,fs-policy,git,pty}`, `renderer/{explorer,editor,terminal}` |
| 3 | `main/providers/{registry,router,gradio}` |
| 4 | `main/agent/{runtime,envelope,policy,patch,recorder,checkpoint}`, `renderer/approvals` |
| 5–10 | per blueprint §16 |

## 3. Phase 1 work breakdown (vertical slices, in order)
1. **Scaffold:**
   - `package.json` with exact pins, the allow-scripts allowlist (electron), electron-vite config, `tsconfig` files and a `.gitignore`;
   - npm scripts: `typecheck`, `test`, `test:e2e`, `build`, `dev`.
   - *Accept when:* `npm run typecheck` and an empty `npm test` both pass.
2. **Secure window:**
   - window factory, `app://` protocol, CSP, navigation/popup/permission guards, single-instance lock.
   - *Accept when:* TESTING §Phase 1 items 1–5 pass.
3. **Contracts and IPC:**
   - Zod schemas from blueprint §4, plus the settings, secret-ref and error envelope;
   - the contract table, the main router (origin, size, validate, authorize, respond) and the generated preload API.
   - *Accept when:* item 6 passes.
4. **Persistence:**
   - `node:sqlite` wrapper, migration runner, backup and safe mode.
   - *Accept when:* item 7 passes.
5. **Settings, secrets and redaction:**
   - settings service, async safeStorage secrets service and the core redactor.
   - *Accept when:* items 8–10 pass.
6. **Design system and shell:**
   - token CSS (3 layers, 8 accents, 3 themes), with workbench regions as an empty, accessible layout: Explorer, Editor, Assistant, Terminal, Preview;
   - settings panel for theme and accent;
   - a startup timing mark.
   - *Accept when:* items 11–12 pass.

**Phase 1 exit report** lists:
- changed files, exact commands and their actual output;
- unverified items, residual risks and Phase 2 readiness.

## 4. Deferred decisions (owner phase · default until decided)
| Decision | Phase | Default meanwhile |
|---|---|---|
| OS-level sandbox for external CLIs and project commands (AppContainer / Windows Sandbox / WSL / none + disclosure) | 5/7 | None. Explicit consent plus disclosure (SECURITY §7) |
| Windows Credential Manager adapter | 3 | No. safeStorage only, disclosed |
| Codex CLI support on native Windows; exact flags | 7 | Unsupported until a compatibility matrix exists. Codex is not installed now |
| Claude Code flag matrix re-verification | 7 | Flags observed in 2.1.251 `--help` only |
| Per-Space Gradio/ZeroGPU capability matrix; ZeroGPU identity passing | 3 | All capabilities `unknown` |
| Gradio status-event schema and server-side cancel semantics | 3 | Client `cancel()` treated as best-effort |
| Dirty/untracked primary checkout handling before worktree creation | 7 | Refuse and ask the user |
| Moving SQLite to a utility process | 10 | Main process, small queries |
| TypeScript 7 → 6 fallback | any | TS 7.0.x |
| Measured performance budgets | 10 | FEASIBILITY §5 targets |
| Monaco `worker-src blob:` CSP need | 2 | **Resolved:** not needed; `worker-src 'self'`, covered by E2E |

## 5. Change control
- Changes to architecture, dependencies or security baseline need a short entry in `docs/CHANGELOG-DECISIONS.md` (created on first change). The entry covers what changed, why, the impact, the alternatives considered and the tests affected.
- The blueprint stays canonical. If a change contradicts it, update the blueprint in the same commit and note it in REVISION_2_AUDIT.md.
- New dependencies: give the rationale, pin the exact version, prefer releases ≥ 7 days old, add install scripts to the allowlist only with a reason.

## 6. Gate status
| Gate | Status | Evidence |
|---|---|---|
| A: Feasibility | **Complete** | [FEASIBILITY.md](FEASIBILITY.md): probes for node:sqlite, node-pty/ConPTY and the Electron binary; doc checks; unknowns listed |
| B: Plan | **Complete** | This file §1–§3; [TESTING.md](TESTING.md); [ARCHITECTURE.md](ARCHITECTURE.md) |
| C: Two-pass red team | **Complete** | [SECURITY.md](SECURITY.md) §4–§7. Critical/high findings are mitigated by design with named tests, or accepted and disclosed. Mitigations stay **untested** until their phase |
| D: Spec lock | **Locked 2026-11-06**, pending user review | This file. Changes from here on follow §5 |
| Phase 1 exit | **Passed 2026-11-06** | TESTING.md Phase 1 rows; CHANGELOG-DECISIONS Phase 1 |
| Phase 2 exit | **Passed 2026-11-06**, pending user review | TESTING.md Phase 2 rows; `tests/e2e/workspace.spec.ts`; CHANGELOG-DECISIONS Phase 2; SECURITY §7 items 6–12 |
| Phases 3–10, OUC-2–OUC-4 | **Built, no gate report recorded** | Code and tests exist (see `tests/`, CHANGELOG-DECISIONS). No per-gate pass was written down at the time; do not read this as a pass. Evidence is now compiled per phase in [GATE_REPORTS.md](GATE_REPORTS.md); the pass decision for each is still pending user review |
| Phase 7 Codex adapter | **Not built** | Only the Claude Code and Antigravity (`agent-cli.ts`) adapters exist |
| Phase 10 packaged smoke and soak | **Manual only** | `scripts/soak.cjs`; not run by `npm test` or any CI. Installer and fuses verification deferred (CHANGELOG-DECISIONS) |
