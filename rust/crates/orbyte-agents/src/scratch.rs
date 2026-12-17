//! Pre-approval checks ("Check before approving"): a throwaway copy of the project with one waiting change applied,
//! where the project's own lint / typecheck / test / build scripts run. The real folder is never written.
//!
//! Why a copy and not `git worktree add`: a worktree starts from a commit, so the user's uncommitted edits (which the
//! change was made against) would be missing and the checks would test the wrong code. The copy takes the working
//! tree as it is, minus version-control data and build output; `node_modules` is linked (a directory junction on
//! Windows), not copied. The copy is removed when the check ends, whatever the outcome.
use orbyte_core::{AppError, AppResult, ErrorCode};
use std::path::{Component, Path, PathBuf};

const MAX_FILES: usize = 20_000;
const MAX_BYTES: u64 = 300 * 1024 * 1024;
/// Not copied: version control, dependencies (linked instead), build output and app data.
const SKIP_DIRS: &[&str] = &[".git", "node_modules", "target", "dist", "build", "out", ".next", "coverage", ".orbyte", ".turbo", ".cache"];

pub struct Scratch {
    pub dir: PathBuf,
    link: Option<PathBuf>,
}

impl Drop for Scratch {
    fn drop(&mut self) {
        // The link goes first so removing the copy can never reach the real node_modules.
        if let Some(l) = &self.link {
            let _ = std::fs::remove_dir(l).or_else(|_| std::fs::remove_file(l));
        }
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn safe_rel(rel: &str) -> Option<PathBuf> {
    let p = Path::new(rel);
    if rel.is_empty() || p.is_absolute() || p.components().any(|c| !matches!(c, Component::Normal(_))) {
        return None;
    }
    Some(p.to_path_buf())
}

fn copy_tree(from: &Path, to: &Path, files: &mut usize, bytes: &mut u64) -> AppResult<()> {
    std::fs::create_dir_all(to).map_err(|e| AppError::internal(format!("Could not make the scratch copy: {e}")))?;
    let rd = std::fs::read_dir(from).map_err(|e| AppError::internal(format!("Could not read {}: {e}", from.display())))?;
    for ent in rd.flatten() {
        let name = ent.file_name();
        let Ok(ft) = ent.file_type() else { continue };
        if ft.is_symlink() {
            continue; // links are not followed out of the project
        }
        let src = ent.path();
        let dst = to.join(&name);
        if ft.is_dir() {
            if SKIP_DIRS.iter().any(|s| name.eq_ignore_ascii_case(s)) {
                continue;
            }
            copy_tree(&src, &dst, files, bytes)?;
        } else if ft.is_file() {
            *files += 1;
            *bytes += ent.metadata().map(|m| m.len()).unwrap_or(0);
            if *files > MAX_FILES || *bytes > MAX_BYTES {
                return Err(AppError::validation("This project is too large to copy for a check before approval (over 20,000 files or 300 MB outside node_modules and build folders). Approve, then run Proof instead."));
            }
            std::fs::copy(&src, &dst).map_err(|e| AppError::internal(format!("Could not copy {}: {e}", src.display())))?;
        }
    }
    Ok(())
}

fn link_dir(target: &Path, link: &Path) -> bool {
    #[cfg(windows)]
    {
        // A junction needs no admin rights or Developer Mode, unlike a directory symlink.
        std::process::Command::new("cmd")
            .args(["/D", "/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }
    #[cfg(not(windows))]
    {
        std::os::unix::fs::symlink(target, link).is_ok()
    }
}

/// A copy of `root` with `rel` set to `proposed`. Blocking: call from spawn_blocking.
pub fn make(root: &Path, rel: &str, proposed: &str) -> AppResult<Scratch> {
    let rel = safe_rel(rel).ok_or_else(|| AppError::validation("The change has an invalid path"))?;
    let dir = std::env::temp_dir().join(format!("orbyte-check-{}", crate::util::new_id()));
    let mut s = Scratch { dir: dir.clone(), link: None };
    let (mut files, mut bytes) = (0, 0);
    copy_tree(root, &dir, &mut files, &mut bytes)?;
    let nm = root.join("node_modules");
    if nm.is_dir() {
        let l = dir.join("node_modules");
        if !link_dir(&nm, &l) {
            return Err(AppError::new(ErrorCode::Internal, "Could not link node_modules into the scratch copy, so the checks could not run."));
        }
        s.link = Some(l);
    }
    let target = dir.join(&rel);
    if let Some(p) = target.parent() {
        std::fs::create_dir_all(p).map_err(|e| AppError::internal(format!("Could not write the change into the scratch copy: {e}")))?;
    }
    std::fs::write(&target, proposed).map_err(|e| AppError::internal(format!("Could not write the change into the scratch copy: {e}")))?;
    Ok(s)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copies_the_tree_applies_the_change_and_cleans_up_without_touching_the_original() {
        let w = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(w.path().join("src")).unwrap();
        std::fs::create_dir_all(w.path().join(".git")).unwrap();
        std::fs::create_dir_all(w.path().join("node_modules/dep")).unwrap();
        std::fs::write(w.path().join("node_modules/dep/index.js"), "x").unwrap();
        std::fs::write(w.path().join("src/a.ts"), "old").unwrap();
        std::fs::write(w.path().join(".git/HEAD"), "ref").unwrap();
        let dir;
        {
            let s = make(w.path(), "src/a.ts", "new").unwrap();
            dir = s.dir.clone();
            assert_eq!(std::fs::read_to_string(s.dir.join("src/a.ts")).unwrap(), "new");
            assert!(!s.dir.join(".git").exists());
            assert_eq!(std::fs::read_to_string(s.dir.join("node_modules/dep/index.js")).unwrap(), "x");
        }
        assert!(!dir.exists());
        assert_eq!(std::fs::read_to_string(w.path().join("src/a.ts")).unwrap(), "old");
        assert_eq!(std::fs::read_to_string(w.path().join("node_modules/dep/index.js")).unwrap(), "x");
    }

    #[test]
    fn refuses_paths_outside_the_project() {
        let w = tempfile::tempdir().unwrap();
        assert!(make(w.path(), "../x.ts", "").is_err());
        assert!(make(w.path(), "C:/x.ts", "").is_err());
    }
}
