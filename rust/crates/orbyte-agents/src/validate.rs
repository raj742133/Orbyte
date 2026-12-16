//! Checks that mirror the Zod refinements of the TS contract (uuid, model slugs, relative paths).
use once_cell::sync::Lazy;
use orbyte_core::AppError;
use regex::Regex;

static UUID: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$").unwrap()
});
/// `ModelSlug` / the agy model regex: never starts with `-`, so it can never be read as a flag.
pub static MODEL_SLUG: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$").unwrap());
/// Claude model ids may also contain `[` `]` (e.g. `opus[1m]`).
pub static CLAUDE_MODEL: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._:\-\[\]]{0,99}$").unwrap());

pub fn is_uuid(s: &str) -> bool {
    UUID.is_match(s)
}

pub fn uuid_field(field: &str, s: &str) -> Result<(), AppError> {
    if is_uuid(s) {
        Ok(())
    } else {
        Err(AppError::validation(format!("Invalid request at {field}: Invalid UUID")))
    }
}

pub fn len_between(field: &str, s: &str, min: usize, max: usize) -> Result<(), AppError> {
    let n = s.chars().count();
    if n < min {
        return Err(AppError::validation(format!("Invalid request at {field}: Too small: expected string to have >={min} characters")));
    }
    if n > max {
        return Err(AppError::validation(format!("Invalid request at {field}: Too big: expected string to have <={max} characters")));
    }
    Ok(())
}

pub fn model_slug(field: &str, s: &str) -> Result<(), AppError> {
    if MODEL_SLUG.is_match(s) {
        Ok(())
    } else {
        Err(AppError::validation(format!("Invalid request at {field}: Invalid string: must match pattern")))
    }
}

/// `RelPath` (editor schemas): 1..1024 chars, not absolute or a drive path, no `..` segment, no NUL.
pub fn is_rel_path(p: &str) -> bool {
    let n = p.chars().count();
    if n == 0 || n > 1024 || p.contains('\0') {
        return false;
    }
    let b = p.as_bytes();
    if b[0] == b'/' || b[0] == b'\\' || (b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':') {
        return false;
    }
    !p.split(['/', '\\']).any(|s| s == "..")
}
