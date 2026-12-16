//! Orbyte workspace: the open folder per project (`workspace:*`), its path policy, atomic saves, the change
//! watcher (`workspace:changed`), and the integrated terminals (`terminal:*`, `terminal:data` / `terminal:exit`).
//! Ports `src/main/{workspace,workspace-session,fs-policy,fs-retry,watcher,pty}.ts`.

pub mod policy;
pub mod proctree;
pub mod pty;
pub mod retry;
pub mod session;
pub mod watcher;
pub mod workspace;

pub use session::{close, current, open_root, set_trash_mode, TrashMode, WorkspaceInfo};

/// Adds the `workspace:*` and `terminal:*` channels.
pub fn register(r: &mut orbyte_core::Router) {
    session::register(r);
    pty::register(r);
}

/// Nothing runs in the background until a folder is opened (watchers start with the folder).
pub fn init(_services: &std::sync::Arc<orbyte_core::Services>) {}
