// Ports tests/unit/workspace.test.ts and tests/security/path-policy.test.ts: encodings, EOL, stale-hash conflicts
// (R13), atomic rename, TOCTOU (R2), path policy (R1, R2, P2-1, P2-2).
use orbyte_core::ErrorCode;
use orbyte_workspace::policy::{open_workspace_root, WorkspacePolicy};
use orbyte_workspace::workspace::{decode_text, encode_text, sha256, Decoded, Encoding, Eol, Hooks, Workspace, MAX_READ_BYTES};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

struct Fx {
    _dir: tempfile::TempDir,
    base: PathBuf,
    root: PathBuf,
}

fn fx() -> Fx {
    let dir = tempfile::Builder::new().prefix("orbyte-ws-").tempdir().unwrap();
    let base = dunce::canonicalize(dir.path()).unwrap();
    let root = base.join("ws");
    fs::create_dir_all(root.join("src")).unwrap();
    Fx { _dir: dir, base, root }
}

impl Fx {
    fn ws(&self, hooks: Hooks) -> Workspace {
        Workspace::new(WorkspacePolicy::new(&self.root), hooks)
    }
    fn put(&self, rel: &str, data: impl AsRef<[u8]>) {
        fs::write(self.root.join(rel), data).unwrap();
    }
    fn tmp_left(&self) -> Vec<String> {
        fs::read_dir(self.root.join("src")).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).filter(|n| n.ends_with(".tmp")).collect()
    }
}

fn code<T: std::fmt::Debug>(r: Result<T, orbyte_core::AppError>) -> ErrorCode {
    r.unwrap_err().code
}

#[cfg(windows)]
fn junction(target: &Path, link: &Path) {
    let out = std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).arg(link).arg(target).output().unwrap();
    assert!(out.status.success(), "mklink failed: {}", String::from_utf8_lossy(&out.stderr));
}

#[test]
fn decode_encode_round_trip_keeps_crlf() {
    for enc in [Encoding::Utf8, Encoding::Utf8bom, Encoding::Utf16le] {
        let bytes = encode_text("a\nb\r\nc", enc, Eol::Crlf);
        assert_eq!(decode_text(&bytes).unwrap(), Decoded { content: "a\r\nb\r\nc".into(), encoding: enc, eol: Eol::Crlf });
    }
}

#[test]
fn rejects_binary_and_invalid_utf8() {
    assert_eq!(code(decode_text(&[0x50, 0x4b, 0x03, 0x04, 0x00, 0x00])), ErrorCode::Binary);
    assert_eq!(code(decode_text(&[0xc3, 0x28])), ErrorCode::Binary);
    assert_eq!(code(decode_text(&[0xff, 0xfe, 0x41])), ErrorCode::Binary);
}

#[test]
fn lists_folders_first_sorted() {
    let f = fx();
    f.put("src/b.ts", "");
    f.put("a.md", "");
    fs::create_dir(f.root.join("zdir")).unwrap();
    let res = f.ws(Hooks::default()).list("").unwrap();
    let got: Vec<(&str, &str)> = res.entries.iter().map(|e| (e.name.as_str(), e.kind)).collect();
    assert_eq!(got, vec![("src", "dir"), ("zdir", "dir"), ("a.md", "file")]);
    let sub = f.ws(Hooks::default()).list("src").unwrap();
    assert_eq!((sub.entries[0].name.as_str(), sub.entries[0].path.as_str(), sub.entries[0].kind), ("b.ts", "src/b.ts", "file"));
}

#[test]
fn reads_text_with_hash_refuses_large_missing_and_folders() {
    let f = fx();
    f.put("src/a.ts", "x\r\ny\r\n");
    let r = f.ws(Hooks::default()).read("src/a.ts").unwrap();
    assert_eq!((r.content.as_str(), r.encoding, r.eol, r.size), ("x\r\ny\r\n", Encoding::Utf8, Eol::Crlf, 6));
    assert_eq!(r.hash, sha256(b"x\r\ny\r\n"));
    f.put("big.txt", vec![0x61u8; MAX_READ_BYTES as usize + 1]);
    let w = f.ws(Hooks::default());
    assert_eq!(code(w.read("big.txt")), ErrorCode::TooLarge);
    assert_eq!(code(w.read("nope.txt")), ErrorCode::NotFound);
    assert_eq!(code(w.read("src")), ErrorCode::PathRejected);
    let b = w.read_binary("big.txt").unwrap();
    assert_eq!(b.size, MAX_READ_BYTES + 1);
}

#[test]
fn saves_atomically_keeping_bom_and_crlf() {
    let f = fx();
    f.put("src/a.ts", encode_text("one\r\ntwo\r\n", Encoding::Utf8bom, Eol::Crlf));
    let w = f.ws(Hooks::default());
    let r = w.read("src/a.ts").unwrap();
    let res = w.write("src/a.ts", "one\ntwo\nthree\n", Some(&r.hash)).unwrap();
    let disk = fs::read(f.root.join("src/a.ts")).unwrap();
    assert_eq!(disk, encode_text("one\r\ntwo\r\nthree\r\n", Encoding::Utf8bom, Eol::Crlf));
    assert_eq!(res.hash, sha256(&disk));
    assert!(f.tmp_left().is_empty());
}

#[test]
fn creates_only_with_null_hash() {
    let f = fx();
    let w = f.ws(Hooks::default());
    w.write("src/new.ts", "hi", None).unwrap();
    assert_eq!(fs::read_to_string(f.root.join("src/new.ts")).unwrap(), "hi");
    assert_eq!(code(w.write("src/new.ts", "again", None)), ErrorCode::Conflict);
    assert_eq!(code(w.write("src/missing/x.ts", "x", None)), ErrorCode::NotFound);
}

#[test]
fn refuses_stale_hash_and_keeps_concurrent_edit() {
    let f = fx();
    f.put("src/a.ts", "v1");
    let w = f.ws(Hooks::default());
    let r = w.read("src/a.ts").unwrap();
    f.put("src/a.ts", "edited elsewhere");
    assert_eq!(code(w.write("src/a.ts", "mine", Some(&r.hash))), ErrorCode::Conflict);
    assert_eq!(fs::read_to_string(f.root.join("src/a.ts")).unwrap(), "edited elsewhere");
}

#[test]
fn aborts_when_file_changes_before_rename() {
    let f = fx();
    f.put("src/a.ts", "v1");
    let target = f.root.join("src/a.ts");
    let hooks = Hooks { before_commit: Some(Arc::new(move || fs::write(&target, "raced").unwrap())), ..Default::default() };
    let w = f.ws(hooks);
    let r = w.read("src/a.ts").unwrap();
    assert_eq!(code(w.write("src/a.ts", "mine", Some(&r.hash))), ErrorCode::Conflict);
    assert_eq!(fs::read_to_string(f.root.join("src/a.ts")).unwrap(), "raced");
    assert!(f.tmp_left().is_empty());
}

#[cfg(windows)]
#[test]
fn aborts_when_parent_is_swapped_for_a_junction_mid_save() {
    let f = fx();
    let outside = f.base.join("outside");
    fs::create_dir(&outside).unwrap();
    f.put("src/a.ts", "v1");
    let (root, out2) = (f.root.clone(), outside.clone());
    let hooks = Hooks {
        before_commit: Some(Arc::new(move || {
            fs::rename(root.join("src"), root.join("src-moved")).unwrap();
            junction(&out2, &root.join("src"));
        })),
        ..Default::default()
    };
    let w = f.ws(hooks);
    let r = w.read("src/a.ts").unwrap();
    assert_eq!(code(w.write("src/a.ts", "evil", Some(&r.hash))), ErrorCode::PathRejected);
    assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
    let _ = fs::remove_dir(f.root.join("src"));
}

#[test]
fn refuses_traversal_and_absolute_before_touching_disk() {
    let f = fx();
    let w = f.ws(Hooks::default());
    assert_eq!(code(w.write("../escape.txt", "x", None)), ErrorCode::PathRejected);
    assert_eq!(code(w.write(&f.base.join("abs.txt").to_string_lossy(), "x", None)), ErrorCode::PathRejected);
    assert!(!f.base.join("escape.txt").exists());
}

#[cfg(windows)]
#[test]
fn locked_target_is_retried_and_fails_or_saves_cleanly() {
    let f = fx();
    f.put("src/a.ts", "v1");
    let w = f.ws(Hooks { log: Some(Arc::new(|_| {})), ..Default::default() });
    let r = w.read("src/a.ts").unwrap();
    // Rust opens with FILE_SHARE_DELETE, so use share mode 0 for a real lock.
    use std::os::windows::fs::OpenOptionsExt;
    let fh = fs::OpenOptions::new().read(true).share_mode(0).open(f.root.join("src/a.ts")).unwrap();
    let res = w.write("src/a.ts", "v2", Some(&r.hash));
    assert!(res.is_err(), "a fully locked file cannot be saved");
    assert!(f.tmp_left().is_empty());
    drop(fh);
}

#[cfg(windows)]
mod acl {
    use super::*;
    fn icacls() -> PathBuf {
        PathBuf::from(std::env::var("SystemRoot").unwrap_or("C:\\Windows".into())).join("System32").join("icacls.exe")
    }
    fn acl(p: &Path) -> String {
        String::from_utf8_lossy(&std::process::Command::new(icacls()).arg(p).output().unwrap().stdout).into_owned()
    }
    const GUESTS: &str = "S-1-5-32-546";

    #[test]
    fn keeps_an_explicit_ace_across_a_save() {
        let f = fx();
        f.put("src/acl.txt", "one");
        let p = f.root.join("src/acl.txt");
        assert!(std::process::Command::new(icacls()).arg(&p).args(["/grant", &format!("*{GUESTS}:(R)")]).status().unwrap().success());
        assert!(acl(&p).to_lowercase().contains("guests:(r)"));
        let w = f.ws(Hooks::default());
        let r = w.read("src/acl.txt").unwrap();
        w.write("src/acl.txt", "two", Some(&r.hash)).unwrap();
        assert_eq!(fs::read_to_string(&p).unwrap(), "two");
        assert!(acl(&p).to_lowercase().contains("guests:(r)"));
        assert!(f.tmp_left().is_empty());
    }

    #[test]
    fn leaves_an_ordinary_file_unchanged() {
        let f = fx();
        f.put("src/plain.txt", "one");
        let p = f.root.join("src/plain.txt");
        let norm = |s: String| s.split_once(char::is_whitespace).map(|x| x.1.to_string()).unwrap_or(s).replace("(I)", "").split_whitespace().collect::<Vec<_>>().join(" ");
        let before = norm(acl(&p));
        let w = f.ws(Hooks::default());
        let r = w.read("src/plain.txt").unwrap();
        w.write("src/plain.txt", "two", Some(&r.hash)).unwrap();
        assert_eq!(norm(acl(&p)), before);
    }
}

// ---- path policy ----

#[cfg(windows)]
fn policy_fx() -> (Fx, PathBuf) {
    let f = fx();
    let root = &f.root;
    let outside = f.base.join("ws2");
    fs::create_dir(&outside).unwrap();
    fs::write(root.join("src").join("a.txt"), "inside").unwrap();
    fs::write(outside.join("secret.txt"), "outside").unwrap();
    fs::create_dir(root.join("real")).unwrap();
    fs::write(root.join("real").join("f.txt"), "x").unwrap();
    fs::create_dir(root.join(".git")).unwrap();
    fs::write(root.join(".git").join("config"), "[core]\n").unwrap();
    junction(&outside, &root.join("escape"));
    junction(&root.join("real"), &root.join("innerlink"));
    (f, outside)
}

#[cfg(windows)]
#[test]
fn policy_resolves_inside_and_rejects_escapes() {
    let (f, outside) = policy_fx();
    let p = WorkspacePolicy::new(&f.root);
    let r = p.resolve_for_read("src/a.txt").unwrap();
    assert_eq!((r.abs, r.exists), (f.root.join("src").join("a.txt"), true));
    let r = p.resolve_for_write("src/new/deep.txt").unwrap();
    assert_eq!((r.abs, r.exists), (f.root.join("src").join("new").join("deep.txt"), false));
    let r = p.resolve_for_read("").unwrap();
    assert_eq!((r.abs, r.exists), (f.root.clone(), true));
    // A junction that escapes (R2), for reads and writes.
    assert_eq!(code(p.resolve_for_read("escape/secret.txt")), ErrorCode::PathRejected);
    assert_eq!(code(p.resolve_for_write("escape/new.txt")), ErrorCode::PathRejected);
    // Inside junction: reads allowed, writes refused (v1 rule).
    assert_eq!(p.resolve_for_read("innerlink/f.txt").unwrap().abs, f.root.join("real").join("f.txt"));
    assert_eq!(code(p.resolve_for_write("innerlink/f.txt")), ErrorCode::PathRejected);
    assert!(!orbyte_workspace::policy::is_inside(&f.root.to_string_lossy(), &outside.join("secret.txt").to_string_lossy()));
    assert_eq!(code(p.resolve_for_read("../ws2/secret.txt")), ErrorCode::PathRejected);
    // .git is read-only from the editor.
    for rel in [".git", ".git/config", ".GIT/hooks/pre-commit", "src/.git/x", ".Git/new/deep.txt"] {
        assert_eq!(code(p.resolve_for_write(rel)), ErrorCode::PathRejected, "{rel}");
    }
    assert!(p.resolve_for_read(".git/config").unwrap().exists);
    assert_eq!(p.resolve_for_write(".gitignore").unwrap().abs, f.root.join(".gitignore"));
    // Case variants resolve to the same canonical path.
    assert_eq!(p.resolve_for_read("SRC/A.TXT").unwrap().abs.to_string_lossy().to_lowercase(), f.root.join("src").join("a.txt").to_string_lossy().to_lowercase());
    let _ = fs::remove_dir(f.root.join("escape"));
    let _ = fs::remove_dir(f.root.join("innerlink"));
}

#[test]
fn open_root_canonicalizes_and_rejects() {
    let f = fx();
    fs::write(f.root.join("src").join("a.txt"), "x").unwrap();
    assert_eq!(open_workspace_root(&f.root).unwrap(), f.root);
    if cfg!(windows) {
        assert_eq!(code(open_workspace_root(Path::new("\\\\server\\share"))), ErrorCode::PathRejected);
    }
    assert_eq!(code(open_workspace_root(&f.root.join("src").join("a.txt"))), ErrorCode::PathRejected);
    assert_eq!(code(open_workspace_root(&f.root.join("missing"))), ErrorCode::PathRejected);
}

#[test]
fn icacls_ace_parsing() {
    use orbyte_workspace::workspace::has_custom_ace;
    let inherited = "C:\\x\\a.txt NT AUTHORITY\\SYSTEM:(I)(F)\n           BUILTIN\\Administrators:(I)(F)\n";
    assert!(!has_custom_ace(inherited));
    assert!(has_custom_ace("C:\\x\\a.txt BUILTIN\\Guests:(R)\n           BUILTIN\\Administrators:(I)(F)\n"));
}
