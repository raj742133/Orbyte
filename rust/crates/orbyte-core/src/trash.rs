//! Recoverable deletes: the OS trash (the Recycle Bin on Windows), like Electron's `shell.trashItem`.

use crate::AppError;
use std::path::Path;

/// Moves a file or folder to the OS trash (the Recycle Bin on Windows). Fails and leaves it in place otherwise.
pub fn to_trash(abs: &Path) -> Result<(), AppError> {
    if !abs.is_absolute() {
        return Err(AppError::internal("trash needs an absolute path"));
    }
    if !abs.exists() {
        return Err(AppError::not_found("The item no longer exists."));
    }
    trash::delete(abs).map_err(|e| AppError::internal(format!("Could not move it to the Recycle Bin: {e}")))?;
    if abs.exists() {
        return Err(AppError::internal("Could not move it to the Recycle Bin."));
    }
    Ok(())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    #[ignore = "puts two small temp files in the real Recycle Bin; run with --ignored"]
    fn moves_files_and_folders_out_and_refuses_relative_paths() {
        let base = std::env::temp_dir().join(format!("orbyte-trash-{}", std::process::id()));
        std::fs::create_dir_all(base.join("dir/sub")).unwrap();
        std::fs::write(base.join("dir/sub/a.txt"), "x").unwrap();
        std::fs::write(base.join("one.txt"), "y").unwrap();
        to_trash(&base.join("one.txt")).unwrap();
        assert!(!base.join("one.txt").exists());
        to_trash(&base.join("dir")).unwrap();
        assert!(!base.join("dir").exists());
        assert!(to_trash(Path::new("relative.txt")).is_err());
        assert!(to_trash(&base.join("missing.txt")).is_err());
        let _ = std::fs::remove_dir_all(&base);
    }
}
