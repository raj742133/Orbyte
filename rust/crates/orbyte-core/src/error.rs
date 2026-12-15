//! The error envelope shared with the renderer: `{ ok: false, code, message }`.
use serde::{Deserialize, Serialize};

/// Same values as `ErrorCode` in `src/shared/schemas/app.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    UnknownChannel,
    ForbiddenOrigin,
    PayloadTooLarge,
    Validation,
    PermissionDenied,
    SafeMode,
    SecretsUnavailable,
    NotFound,
    Internal,
    PathRejected,
    Conflict,
    TooLarge,
    Binary,
    NoWorkspace,
    Busy,
    GitUnavailable,
    ProviderNotFound,
    ProviderFailed,
}

/// An error a handler returns on purpose; its message reaches the user (after redaction).
/// Any other failure should be mapped to `AppError::internal`, whose details are logged, not shown.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{code:?}: {message}")]
pub struct AppError {
    pub code: ErrorCode,
    pub message: String,
}

pub type AppResult<T> = Result<T, AppError>;

impl AppError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
    pub fn validation(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Validation, message)
    }
    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::NotFound, message)
    }
    pub fn no_workspace() -> Self {
        Self::new(ErrorCode::NoWorkspace, "Open a folder first.")
    }
    pub fn path_rejected(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::PathRejected, message)
    }
    pub fn busy(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Busy, message)
    }
    /// An unexpected failure: the user sees "Internal error"; the detail goes to the log only.
    pub fn internal(detail: impl std::fmt::Display) -> Self {
        eprintln!("[orbyte] internal error: {detail}");
        Self::new(ErrorCode::Internal, "Internal error")
    }
}

impl From<std::io::Error> for AppError {
    fn from(e: std::io::Error) -> Self {
        match e.kind() {
            std::io::ErrorKind::NotFound => AppError::not_found("Not found."),
            std::io::ErrorKind::PermissionDenied => AppError::new(ErrorCode::PermissionDenied, "Permission denied."),
            _ => AppError::internal(e),
        }
    }
}
