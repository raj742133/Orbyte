//! Orbyte core: the IPC router (same contract as the Electron main process), the error envelope, the shared
//! services every area crate uses (project roots, settings, secrets, events, safe mode), and process helpers.
//!
//! Area crates (`orbyte-workspace`, `orbyte-git`, ...) each expose `pub fn register(r: &mut Router)` and keep
//! their own per-project state. Nothing here knows about Tauri: the app crate adapts `Emitter` and calls
//! `Router::dispatch`.

pub mod error;
pub mod process;
pub mod redact;
pub mod router;
pub mod services;
pub mod trash;

pub use error::{AppError, AppResult, ErrorCode};
pub use router::{Ctx, Empty, Perm, Router};
pub use services::{Emitter, MemorySecrets, MemorySettings, ModelRequest, ModelRunner, NoModels, NoShell, RecordingEmitter, SecretStore, Services, SettingsStore, Shell};
pub use tokio_util::sync::CancellationToken;

/// Every IPC channel and event of the TS contract (`src/shared/ipc/channels.ts`), with its permission.
pub const CONTRACT_JSON: &str = include_str!("../channels.json");

/// The project used when a request carries no `projectId` (same as `DEFAULT_PROJECT_ID` in TS).
pub const DEFAULT_PROJECT_ID: &str = "default";
/// Largest accepted request payload, serialized as JSON (same as `MAX_PAYLOAD_BYTES`).
pub const MAX_PAYLOAD_BYTES: usize = 1024 * 1024;
