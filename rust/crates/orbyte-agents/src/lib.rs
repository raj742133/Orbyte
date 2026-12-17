//! Orbyte's chat and agent engine (src/main/providers, src/main/agent, src/main/patch, claude-sessions, todo-tools,
//! agy-test-tools, proof, proof-history). Entry points: `register`, `init`, `set_hooks`, `model_runner`.
pub mod agent;
pub mod agy_test_tools;
pub mod claude_sessions;
pub mod db;
pub mod handlers;
pub mod patch;
pub mod proof;
pub mod providers;
pub mod stream;
pub mod todo;
pub mod usage_history;
pub mod chat_import;
pub mod scratch;
pub mod util;
pub mod validate;
pub mod ws;

pub use agent::hooks::{set_hooks, AgentHooks, ContextInjection, PinnedContext};
pub use agent::tasks::StartInput;
pub use handlers::{cancel_all, model_runner, record_event, register, runner, set_cli_resolve, task_status, worktree_runner};

/// Startup work (recover interrupted runs, purge old attachments and test artifacts).
pub fn init(services: &std::sync::Arc<orbyte_core::Services>) {
    handlers::init(services)
}

pub use providers::turn::Resolve;
pub use stream::CliPath;
