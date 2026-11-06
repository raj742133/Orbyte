# Orbyte IDE — Revision 2 Audit Record

This is a traceability document, not a competing implementation spec. `Orbyte_BUILD_BLUEPRINT.md` is canonical; `README.md` is the product summary; `CLAUDE.md` is operational guidance.

## Corrections incorporated
| Topic | Correction |
|---|---|
| safeStorage | Clarified OS-backed encryption/DPAPI; not direct Credential Manager and not protection from same-user malware |
| Shadow worktrees | Reclassified as change isolation, not a security sandbox |
| Approval semantics | Diff approval does not approve commands, network, credentials, or publishing |
| Token budget | Provider tokenizer first; otherwise conservative heuristic, safety margin, compaction, overflow reporting |
| Text-only tools | Parsing is separate from authorization, path checks, risk policy, limits, and approval |
| Streaming | Early stop only if transport supports reliable cancellation |
| Hugging Face | Standard Gradio, ZeroGPU Gradio, and custom HF APIs are distinct modes |
| Claude routing | Only controls officially exposed by installed CLI may be used |
| Preview | Verify process/origin; restrict navigation, popups, local access; handle CDP lifecycle |
| Phase testing | Test current scope and affected regressions; full suite at release gates |
| Roadmap | Lifecycle clarified as Route → Execute/Coordinate → Record → Verify |
| Recovery | Added event versions, migrations, retention, backup/corruption, conflict-aware restore |
| Skills | Added archive traversal, symlink, decompression, submodule, and rate-limit defenses |

## Deferred decisions for Gate A
- Exact Electron/Node/React/Monaco/Playwright/Gradio/node-pty versions.
- SQLite driver compatibility with selected Electron runtime.
- OS-level sandbox strategy for external CLIs and arbitrary project commands.
- Verified Claude/Codex flags, model controls, permission modes, structured output, and cancellation.
- Actual Gradio/ZeroGPU capability differences for each connected Space.
- Whether a separate Windows Credential Manager adapter is needed.
- Reference hardware and measured performance budgets.
- Dirty/untracked Git worktree handling and crash recovery details.

## Final consistency checklist
- [ ] README links to the one canonical blueprint.
- [ ] CLAUDE.md contains no competing architecture or roadmap.
- [ ] Phase names and order match everywhere.
- [ ] No stale Tauri/Rust, Tailwind/Radix/Framer Motion, Forge references.
- [ ] safeStorage is not mislabeled Credential Manager.
- [ ] Worktrees are not called sandboxes.
- [ ] Provider capabilities and CLI controls are verified, not assumed.
- [ ] Token estimates are not described as exact.
- [ ] Preview process/origin trust and navigation restrictions are specified.
- [ ] Phase gates test only implemented scope and affected regressions.
- [ ] Critical/high threats have tested mitigations or accepted residual risk.
- [ ] Implementation status is evidence-backed and distinct from specification status.

## Recommendation
Use the optimized README and blueprint as the working baseline. Generate `docs/ARCHITECTURE.md`, `docs/SECURITY.md`, `docs/TESTING.md`, and `docs/IMPLEMENTATION_PLAN.md` during Phase 0 from the blueprint. Avoid duplicating roadmaps or maintaining multiple canonical specs.
