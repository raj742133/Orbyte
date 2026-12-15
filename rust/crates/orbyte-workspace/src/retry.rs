//! Bounded retry for Windows file locks (SECURITY R17): max 5 retries, exponential backoff, each logged.
//! Twin of `src/main/fs-retry.ts`; Node's EBUSY/EPERM/EACCES map to sharing/lock violations and access denied.
use std::io;

pub const RETRY_DELAYS_MS: [u64; 5] = [20, 40, 80, 160, 320];

/// The Node error code a retryable error would have, or `None` when it is not retried.
pub fn retry_code(e: &io::Error) -> Option<&'static str> {
    #[cfg(windows)]
    match e.raw_os_error() {
        Some(32) | Some(33) => return Some("EBUSY"), // sharing / lock violation
        Some(5) => return Some("EPERM"),              // access denied
        _ => {}
    }
    #[cfg(unix)]
    match e.raw_os_error() {
        Some(16) => return Some("EBUSY"),
        Some(1) => return Some("EPERM"),
        Some(13) => return Some("EACCES"),
        _ => {}
    }
    match e.kind() {
        io::ErrorKind::ResourceBusy => Some("EBUSY"),
        io::ErrorKind::PermissionDenied => Some("EACCES"),
        _ => None,
    }
}

pub fn with_lock_retry<T>(label: &str, mut op: impl FnMut() -> io::Result<T>, log: &dyn Fn(&str), sleep: &dyn Fn(u64)) -> io::Result<T> {
    let mut attempt = 0usize;
    loop {
        match op() {
            Ok(v) => return Ok(v),
            Err(e) => {
                let Some(code) = retry_code(&e) else { return Err(e) };
                if attempt >= RETRY_DELAYS_MS.len() {
                    return Err(e);
                }
                let delay = RETRY_DELAYS_MS[attempt];
                log(&format!("[fs-retry] {label}: {code}, retry {}/{} in {delay} ms", attempt + 1, RETRY_DELAYS_MS.len()));
                sleep(delay);
                attempt += 1;
            }
        }
    }
}

pub fn real_sleep(ms: u64) {
    std::thread::sleep(std::time::Duration::from_millis(ms));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    fn busy() -> io::Error {
        io::Error::from(io::ErrorKind::ResourceBusy)
    }

    #[test]
    fn retries_busy_with_logged_backoff_then_succeeds() {
        let logs = RefCell::new(0);
        let sleeps = RefCell::new(vec![]);
        let mut n = 0;
        let r = with_lock_retry(
            "t",
            || {
                n += 1;
                if n <= 3 {
                    Err(busy())
                } else {
                    Ok("ok")
                }
            },
            &|_| *logs.borrow_mut() += 1,
            &|ms| sleeps.borrow_mut().push(ms),
        );
        assert_eq!(r.unwrap(), "ok");
        assert_eq!(*sleeps.borrow(), vec![20, 40, 80]);
        assert_eq!(*logs.borrow(), 3);
    }

    #[test]
    fn gives_up_after_five_and_skips_other_errors() {
        let mut calls = 0;
        let r: io::Result<()> = with_lock_retry("t", || { calls += 1; Err(busy()) }, &|_| {}, &|_| {});
        assert_eq!(r.unwrap_err().kind(), io::ErrorKind::ResourceBusy);
        assert_eq!(calls, RETRY_DELAYS_MS.len() + 1);
        let mut calls = 0;
        let r: io::Result<()> = with_lock_retry("t", || { calls += 1; Err(io::Error::from(io::ErrorKind::NotFound)) }, &|_| {}, &|_| {});
        assert_eq!(r.unwrap_err().kind(), io::ErrorKind::NotFound);
        assert_eq!(calls, 1);
    }
}
