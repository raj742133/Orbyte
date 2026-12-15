//! Secrets (port of `secrets.ts`, ARCHITECTURE §6). Only ciphertext and an opaque ref are persisted; no plaintext
//! fallback. Encryption is Windows DPAPI (current user) in place of Electron `safeStorage`; secrets Electron saved
//! (its `v10` AES-GCM format under the DPAPI-wrapped key in `Local State`) are still readable.
use crate::db::{now_ms, pragma, scrub_backups, Db};
use base64::Engine;
use orbyte_core::redact::REDACTOR;
use orbyte_core::{AppError, ErrorCode, SecretStore};
use parking_lot::RwLock;
use serde::Serialize;
use std::path::PathBuf;
use std::sync::Arc;

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

/// The encryption surface the service depends on.
pub trait Encryptor: Send + Sync {
    fn available(&self) -> bool;
    fn encrypt(&self, plain: &str) -> Result<Vec<u8>, String>;
    fn decrypt(&self, cipher: &[u8]) -> Result<String, String>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SecretAction {
    Store,
    Delete,
}

/// Asks the user, in a native dialog the renderer cannot draw or click, before a secret is saved or deleted.
pub type ConfirmSecret = Arc<dyn Fn(SecretAction, &str) -> bool + Send + Sync>;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SecretRef {
    pub id: String,
    pub label: String,
    pub provider_id: String,
    pub created_at: i64,
}

pub struct SecretService {
    db: Db,
    enc: Arc<dyn Encryptor>,
    confirm: RwLock<ConfirmSecret>,
    backups_dir: Option<PathBuf>,
}

fn declined() -> AppError {
    AppError::new(ErrorCode::PermissionDenied, "The secret change was not approved")
}

impl SecretService {
    /// `backups_dir`: where `scrub_backups` removes a deleted secret from backup copies.
    pub fn new(db: Db, enc: Arc<dyn Encryptor>, backups_dir: Option<PathBuf>) -> Self {
        // Until the app wires a dialog, nothing is approved.
        Self { db, enc, confirm: RwLock::new(Arc::new(|_, _| false)), backups_dir }
    }

    pub fn set_confirm(&self, confirm: ConfirmSecret) {
        *self.confirm.write() = confirm;
    }

    fn ask(&self, action: SecretAction, label: &str) -> bool {
        let c = self.confirm.read().clone();
        c(action, label)
    }

    pub fn status(&self) -> bool {
        self.enc.available()
    }

    pub fn list(&self) -> Vec<SecretRef> {
        let g = self.db.lock();
        let Some(db) = g.as_ref() else { return vec![] };
        let Ok(mut s) = db.prepare("SELECT id, label, provider_id, created_at FROM secret_refs ORDER BY created_at") else { return vec![] };
        s.query_map([], |r| Ok(SecretRef { id: r.get(0)?, label: r.get(1)?, provider_id: r.get(2)?, created_at: r.get(3)? }))
            .map(|it| it.filter_map(Result::ok).collect())
            .unwrap_or_default()
    }

    pub fn store(&self, label: &str, provider_id: &str, value: &str) -> Result<SecretRef, AppError> {
        if self.db.lock().is_none() {
            return Err(AppError::new(ErrorCode::SafeMode, "Secrets cannot be saved in safe mode"));
        }
        if !self.enc.available() {
            return Err(AppError::new(ErrorCode::SecretsUnavailable, "OS encryption is unavailable, so Orbyte will not store this secret"));
        }
        REDACTOR.register(value); // before the dialog: the value is already in memory either way
        if !self.ask(SecretAction::Store, label) {
            return Err(declined());
        }
        let cipher = self.enc.encrypt(value).map_err(AppError::internal)?;
        let row = SecretRef { id: uuid::Uuid::new_v4().to_string(), label: label.into(), provider_id: provider_id.into(), created_at: now_ms() };
        let g = self.db.lock();
        let db = g.as_ref().ok_or_else(|| AppError::new(ErrorCode::SafeMode, "Secrets cannot be saved in safe mode"))?;
        db.execute(
            "INSERT INTO secret_refs (id, label, provider_id, ciphertext_b64, created_at) VALUES (?, ?, ?, ?, ?)",
            rusqlite::params![row.id, row.label, row.provider_id, B64.encode(cipher), row.created_at],
        )
        .map_err(AppError::internal)?;
        Ok(row)
    }

    pub fn remove(&self, id: &str) -> Result<bool, AppError> {
        let label: Option<String> = {
            let g = self.db.lock();
            let db = g.as_ref().ok_or_else(|| AppError::new(ErrorCode::SafeMode, "Secrets cannot be deleted in safe mode"))?;
            match db.query_row("SELECT label FROM secret_refs WHERE id = ?", [id], |r| r.get(0)) {
                Ok(l) => Some(l),
                Err(rusqlite::Error::QueryReturnedNoRows) => None,
                Err(e) => return Err(AppError::internal(e)),
            }
        };
        let Some(label) = label else { return Ok(false) };
        if !self.ask(SecretAction::Delete, &label) {
            return Err(declined());
        }
        let changes = {
            let g = self.db.lock();
            let db = g.as_ref().ok_or_else(|| AppError::new(ErrorCode::SafeMode, "Secrets cannot be deleted in safe mode"))?;
            let n = db.execute("DELETE FROM secret_refs WHERE id = ?", [id]).map_err(AppError::internal)?;
            // secure_delete zeroes the freed page; the checkpoint moves that into the main file and empties the WAL.
            let _ = pragma(db, "PRAGMA wal_checkpoint(TRUNCATE)");
            n
        };
        if let Some(dir) = &self.backups_dir {
            scrub_backups(dir, id);
        }
        Ok(changes > 0)
    }

    /// Main-process only. Never exposed over IPC.
    pub fn reveal(&self, id: &str) -> Result<String, AppError> {
        let cipher: String = {
            let g = self.db.lock();
            let row = g.as_ref().map(|db| db.query_row("SELECT ciphertext_b64 FROM secret_refs WHERE id = ?", [id], |r| r.get::<_, String>(0)));
            match row {
                Some(Ok(c)) => c,
                _ => return Err(AppError::not_found("Secret not found")),
            }
        };
        let bytes = B64.decode(cipher.as_bytes()).map_err(AppError::internal)?;
        let plain = self.enc.decrypt(&bytes).map_err(AppError::internal)?;
        REDACTOR.register(&plain);
        Ok(plain)
    }

    /// Startup: decrypts every stored secret once so the redactor knows it before any output is produced.
    pub fn register_all(&self) -> usize {
        if !self.enc.available() {
            return 0;
        }
        let rows: Vec<String> = {
            let g = self.db.lock();
            let Some(db) = g.as_ref() else { return 0 };
            let Ok(mut s) = db.prepare("SELECT ciphertext_b64 FROM secret_refs") else { return 0 };
            s.query_map([], |r| r.get::<_, String>(0)).map(|it| it.filter_map(Result::ok).collect()).unwrap_or_default()
        };
        let mut n = 0;
        for c in rows {
            // Undecryptable (other user/machine): it cannot be revealed either, so nothing to redact.
            if let Some(p) = B64.decode(c.as_bytes()).ok().and_then(|b| self.enc.decrypt(&b).ok()) {
                REDACTOR.register(&p);
                n += 1;
            }
        }
        n
    }

    /// The newest secret whose id or provider id is `name`.
    fn find(&self, name: &str) -> Option<SecretRef> {
        self.list().into_iter().rev().find(|s| s.id == name || s.provider_id == name)
    }
}

/// Name-based view for other crates: `name` is a provider id (`"github"`, `"notion"`) or a secret id.
impl SecretStore for SecretService {
    fn get(&self, name: &str) -> Result<Option<String>, AppError> {
        match self.find(name) {
            Some(r) => self.reveal(&r.id).map(Some),
            None => Ok(None),
        }
    }
    /// Stores a new value for provider `name` (labelled `name`, confirmed by the user) and drops the older ones.
    fn set(&self, name: &str, value: &str) -> Result<(), AppError> {
        let old: Vec<String> = self.list().into_iter().filter(|s| s.provider_id == name).map(|s| s.id).collect();
        let new = self.store(name, name, value)?;
        let g = self.db.lock();
        if let Some(db) = g.as_ref() {
            for id in old.iter().filter(|id| **id != new.id) {
                let _ = db.execute("DELETE FROM secret_refs WHERE id = ?", [id]);
            }
            let _ = pragma(db, "PRAGMA wal_checkpoint(TRUNCATE)");
        }
        drop(g);
        if let Some(dir) = &self.backups_dir {
            for id in &old {
                scrub_backups(dir, id);
            }
        }
        Ok(())
    }
    fn delete(&self, name: &str) -> Result<(), AppError> {
        for s in self.list().into_iter().filter(|s| s.id == name || s.provider_id == name) {
            self.remove(&s.id)?;
        }
        Ok(())
    }
    fn available(&self) -> bool {
        self.enc.available()
    }
}

/// Used where no OS encryption exists (non-Windows builds for now): every store is refused.
pub struct NoEncryption;
impl Encryptor for NoEncryption {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _plain: &str) -> Result<Vec<u8>, String> {
        Err("OS encryption is unavailable".into())
    }
    fn decrypt(&self, _cipher: &[u8]) -> Result<String, String> {
        Err("OS encryption is unavailable".into())
    }
}

/// The platform encryptor. `user_data` is where Electron kept `Local State` (for reading its old secrets).
pub fn os_encryptor(user_data: &std::path::Path) -> Arc<dyn Encryptor> {
    #[cfg(windows)]
    {
        Arc::new(dpapi::Dpapi { local_state: user_data.join("Local State") })
    }
    #[cfg(not(windows))]
    {
        let _ = user_data;
        Arc::new(NoEncryption)
    }
}

#[cfg(windows)]
pub mod dpapi {
    use super::Encryptor;
    use base64::Engine;
    use std::path::PathBuf;
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB};

    pub fn protect(data: &[u8]) -> Result<Vec<u8>, String> {
        let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: null_mut() };
        // SAFETY: input points at `data` for the call; out is allocated by DPAPI and freed with LocalFree below.
        let ok = unsafe { CryptProtectData(&input, null(), null(), null(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out) };
        if ok == 0 {
            return Err(format!("CryptProtectData failed: {}", std::io::Error::last_os_error()));
        }
        let v = unsafe { std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec() };
        unsafe { LocalFree(out.pbData as _) };
        Ok(v)
    }

    pub fn unprotect(data: &[u8]) -> Result<Vec<u8>, String> {
        let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: null_mut() };
        // SAFETY: as in `protect`.
        let ok = unsafe { CryptUnprotectData(&input, null_mut(), null(), null(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out) };
        if ok == 0 {
            return Err(format!("CryptUnprotectData failed: {}", std::io::Error::last_os_error()));
        }
        let v = unsafe { std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec() };
        unsafe { LocalFree(out.pbData as _) };
        Ok(v)
    }

    pub struct Dpapi {
        pub local_state: PathBuf,
    }

    impl Dpapi {
        /// Electron/Chromium `os_crypt` key: `Local State` → `os_crypt.encrypted_key` (base64, "DPAPI" prefix).
        fn electron_key(&self) -> Result<Vec<u8>, String> {
            let text = std::fs::read_to_string(&self.local_state).map_err(|e| e.to_string())?;
            let v: serde_json::Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
            let b64 = v["os_crypt"]["encrypted_key"].as_str().ok_or("no os_crypt key")?;
            let raw = base64::engine::general_purpose::STANDARD.decode(b64).map_err(|e| e.to_string())?;
            let wrapped = raw.strip_prefix(b"DPAPI").ok_or("unknown key format")?;
            unprotect(wrapped)
        }
    }

    impl Encryptor for Dpapi {
        fn available(&self) -> bool {
            protect(b"orbyte").and_then(|c| unprotect(&c)).map(|p| p == b"orbyte").unwrap_or(false)
        }
        fn encrypt(&self, plain: &str) -> Result<Vec<u8>, String> {
            protect(plain.as_bytes())
        }
        fn decrypt(&self, cipher: &[u8]) -> Result<String, String> {
            let plain = if let Some(rest) = cipher.strip_prefix(b"v10") {
                use aes_gcm::aead::{Aead, KeyInit};
                if rest.len() < 12 + 16 {
                    return Err("ciphertext too short".into());
                }
                let key = self.electron_key()?;
                let aes = aes_gcm::Aes256Gcm::new_from_slice(&key).map_err(|e| e.to_string())?;
                aes.decrypt(aes_gcm::Nonce::from_slice(&rest[..12]), &rest[12..]).map_err(|_| "decryption failed".to_string())?
            } else {
                unprotect(cipher)?
            };
            String::from_utf8(plain).map_err(|e| e.to_string())
        }
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// Reversible stand-in for OS encryption; output never contains the input bytes.
    pub struct FakeEnc(pub bool);
    impl Encryptor for FakeEnc {
        fn available(&self) -> bool {
            self.0
        }
        fn encrypt(&self, plain: &str) -> Result<Vec<u8>, String> {
            Ok(plain.bytes().map(|b| b ^ 0xa5).collect())
        }
        fn decrypt(&self, cipher: &[u8]) -> Result<String, String> {
            String::from_utf8(cipher.iter().map(|b| b ^ 0xa5).collect()).map_err(|e| e.to_string())
        }
    }

    #[cfg(windows)]
    #[test]
    fn dpapi_round_trip() {
        let d = dpapi::Dpapi { local_state: PathBuf::from("does-not-exist") };
        assert!(d.available());
        let c = d.encrypt("hello secret").unwrap();
        assert!(!c.windows(12).any(|w| w == b"hello secret"));
        assert_eq!(d.decrypt(&c).unwrap(), "hello secret");
        assert!(d.decrypt(b"v10garbage-without-key-material-xxxxxxxxxxxxxx").is_err());
    }

    #[cfg(windows)]
    #[test]
    fn reads_electron_v10_secrets() {
        use aes_gcm::aead::{Aead, KeyInit};
        let dir = tempfile::tempdir().unwrap();
        let key = [7u8; 32];
        let mut wrapped = b"DPAPI".to_vec();
        wrapped.extend(dpapi::protect(&key).unwrap());
        let ls = serde_json::json!({ "os_crypt": { "encrypted_key": B64.encode(&wrapped) } });
        std::fs::write(dir.path().join("Local State"), ls.to_string()).unwrap();
        let nonce = [3u8; 12];
        let aes = aes_gcm::Aes256Gcm::new_from_slice(&key).unwrap();
        let mut blob = b"v10".to_vec();
        blob.extend(nonce);
        blob.extend(aes.encrypt(aes_gcm::Nonce::from_slice(&nonce), b"old electron secret".as_ref()).unwrap());
        let d = dpapi::Dpapi { local_state: dir.path().join("Local State") };
        assert_eq!(d.decrypt(&blob).unwrap(), "old electron secret");
    }
}
