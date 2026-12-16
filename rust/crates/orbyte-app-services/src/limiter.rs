//! Global concurrency limiter shared by every project (port of `limiter.ts`). Callers wait in FIFO order for a slot;
//! a waiter can be abandoned through a cancellation token. The slot is released when the returned `Slot` is dropped
//! (or `release()`d), exactly once.
use orbyte_core::CancellationToken;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

pub struct Limiter {
    sem: Arc<Semaphore>,
    max: usize,
    waiting: AtomicUsize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Aborted;

impl std::fmt::Display for Aborted {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("aborted")
    }
}

pub struct Slot {
    _permit: OwnedSemaphorePermit,
}

impl Slot {
    pub fn release(self) {}
}

struct WaitGuard<'a>(&'a AtomicUsize);
impl Drop for WaitGuard<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

impl Limiter {
    pub fn new(max: usize) -> Self {
        Self { sem: Arc::new(Semaphore::new(max)), max, waiting: AtomicUsize::new(0) }
    }

    /// Resolves with a slot once one is free (FIFO). Fails, leaving the queue, if `cancel` fires first.
    pub async fn acquire(&self, cancel: Option<&CancellationToken>) -> Result<Slot, Aborted> {
        if cancel.map(|c| c.is_cancelled()).unwrap_or(false) {
            return Err(Aborted);
        }
        if let Ok(p) = self.sem.clone().try_acquire_owned() {
            return Ok(Slot { _permit: p });
        }
        self.waiting.fetch_add(1, Ordering::SeqCst);
        let _g = WaitGuard(&self.waiting);
        let acquire = self.sem.clone().acquire_owned();
        let permit = match cancel {
            Some(c) => tokio::select! {
                p = acquire => p,
                _ = c.cancelled() => return Err(Aborted),
            },
            None => acquire.await,
        };
        permit.map(|p| Slot { _permit: p }).map_err(|_| Aborted)
    }

    pub fn running(&self) -> usize {
        self.max - self.sem.available_permits()
    }
    pub fn max(&self) -> usize {
        self.max
    }
    pub fn waiting(&self) -> usize {
        self.waiting.load(Ordering::SeqCst)
    }
}

/// The agent-run limiter (3 at once across every project, as `agentSlots` in index.ts).
pub fn agent_slots(services: &orbyte_core::Services) -> Arc<Limiter> {
    services.singleton("app-services:agent-slots", || Limiter::new(3))
}

#[cfg(test)]
mod tests {
    use super::*;
    use parking_lot::Mutex;

    async fn settle() {
        for _ in 0..20 {
            tokio::task::yield_now().await;
        }
    }

    #[tokio::test]
    async fn fifo_release_once_and_aborted_waiters_leave() {
        let l = Arc::new(Limiter::new(1));
        let r1 = l.acquire(None).await.unwrap();
        let order = Arc::new(Mutex::new(Vec::<i32>::new()));
        let cancel = CancellationToken::new();
        let spawn = |n: i32, c: Option<CancellationToken>| {
            let (l, order) = (l.clone(), order.clone());
            tokio::spawn(async move {
                match l.acquire(c.as_ref()).await {
                    Ok(s) => {
                        order.lock().push(n);
                        Some(s)
                    }
                    Err(_) => {
                        order.lock().push(-n);
                        None
                    }
                }
            })
        };
        let p2 = spawn(2, None);
        settle().await;
        let p3 = spawn(3, Some(cancel.clone()));
        settle().await;
        let p4 = spawn(4, None);
        settle().await;
        assert_eq!(l.waiting(), 3);
        cancel.cancel();
        assert!(p3.await.unwrap().is_none());
        assert_eq!(l.waiting(), 2);
        r1.release();
        let s2 = p2.await.unwrap().unwrap();
        assert_eq!(l.running(), 1);
        drop(s2);
        drop(p4.await.unwrap().unwrap());
        assert_eq!(*order.lock(), vec![-3, 2, 4]);
        assert_eq!(l.running(), 0);
    }

    #[tokio::test]
    async fn already_cancelled_takes_no_slot() {
        let l = Limiter::new(1);
        let c = CancellationToken::new();
        c.cancel();
        assert!(l.acquire(Some(&c)).await.is_err());
        assert_eq!(l.running(), 0);
    }
}
