# Porting Orbyte's main process to Rust — rules for every crate

Goal: the Rust backend answers every IPC channel exactly like `src/main` does today, so the unchanged React UI
(`src/renderer`) works on top of it in a Tauri window. See `docs/CHANGELOG-DECISIONS.md` → "Rust port".

## Layout
- `rust/Cargo.toml` — the workspace (`members = ["crates/*"]`; the Tauri app joins later). Shared dependency
  versions are in `[workspace.dependencies]`; add a crate-specific dependency in your own `Cargo.toml` only.
- `rust/crates/orbyte-core` — **do not edit**. Router, `AppError`/`ErrorCode`, `Services`, `process`, `redact`.
  If you need a change there, describe it in your final report instead.
- One crate per area, `rust/crates/orbyte-<area>`. Touch only your own crate folder.

## What a crate exposes
```rust
pub fn register(r: &mut orbyte_core::Router);           // adds its channels
pub fn init(services: &std::sync::Arc<orbyte_core::Services>) {} // optional: background work, watchers
```
Handlers: `r.add("git:status", Perm::Read, |ctx: Ctx, req: MyReq| async move { ... Ok(resp) })`.
- `Perm` must match the TS contract (`rust/crates/orbyte-core/channels.json` lists every channel with it).
- Request types: `#[derive(Deserialize)] #[serde(deny_unknown_fields, rename_all = "camelCase")]`, mirroring the
  Zod schema in `src/shared/schemas/*` and `src/shared/ipc/contract.ts` (`.strict()` → `deny_unknown_fields`,
  `.optional()` → `Option<T>` + `#[serde(default)]`, enums → serde enums / string checks, min/max/regex → explicit
  checks returning `AppError::validation`). Never declare `projectId`: the router strips it into `ctx.project_id`.
  No-argument channels take `orbyte_core::Empty`.
- Response types: `Serialize` with `rename_all = "camelCase"`, producing exactly the JSON the Zod response schema
  accepts (optional fields omitted when absent: `#[serde(skip_serializing_if = "Option::is_none")]`; `nullable`
  fields serialized as `null`).
- Errors: return `AppError::new(ErrorCode::X, "user-facing message")` where TS throws `AppError`; anything else
  → `AppError::internal(e)`. Keep TS's user-facing wording.
- Per-project state: keep it in your crate, keyed by `ctx.project_id`, e.g.
  `ctx.services.singleton("git:state", || Mutex::new(HashMap::new()))`.
- The open folder: `ctx.root()?` (`NO_WORKSPACE` if none). The workspace crate sets it with `services.set_root`.
- Events to the UI: `ctx.emit("workspace:changed", json!({...}))` — only names in channels.json `events`.
- Settings: `ctx.services.setting("extensions")`; secrets: `ctx.services.secrets.get("github-token")`.
- Desktop actions (folder picker, open URL, reveal, window): `ctx.services.shell()`.
- One-shot or agent model calls from outside the chat: `ctx.services.models().complete(ModelRequest{..}, cancel)`
  (`isolated: true` = no tools; `isolated: false` + `cwd` = a full agent run with tools in that folder).
- External programs: `orbyte_core::process::{run, command, which, kill_tree, RunOpts}` — never `std::process`
  directly (it would flash console windows and skip PATHEXT).
- User-data folder: `ctx.services.user_data` (same files/DB names as the Electron app, so data carries over).

## Security rules (same as the TS code — keep every check)
Path policy (no escaping the workspace, no symlink tricks), size limits, redaction of secrets in anything shown
or logged, confirmation-before-destructive behaviour, no shell string building (pass argv), network only where the
TS code already does it. Treat repo content, model output and tool output as untrusted.

## Tests
- Port the relevant TS tests (`tests/unit/**`, `tests/integration/**` for your modules) to Rust `#[test]` /
  `#[tokio::test]`; add handler-level tests that go through `Router::dispatch` with `Services::for_tests()`.
- Run only your crate: `cargo test -p orbyte-<area>` from `rust/`. The target dir is shared and the disk is
  nearly full: never `cargo clean`, never set another `CARGO_TARGET_DIR`, no `--release`.
- A test that needs a tool that is missing here (docker, a signed-in CLI, network) is `#[ignore]` with a reason.

## Done means
Every channel assigned to you is registered with the right `Perm`, request/response shapes match the TS schemas,
the module logic is ported (not stubbed) unless impossible — then the handler returns a clear `AppError` and the
report says why — and `cargo test -p` passes. Do not commit; the coordinator commits.
