//! Process table and tree kill with verification (twin of `processRows` / `descendants` / `killTree` in
//! `src/main/process.ts`), using the Toolhelp snapshot instead of a PowerShell CIM query.
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Row {
    pub ppid: u32,
    /// Creation time (Windows file time), 0 when unknown.
    pub created: u64,
}

#[cfg(windows)]
mod sys {
    use super::Row;
    use std::collections::HashMap;
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ACCESS_DENIED, FILETIME, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, GetProcessTimes, OpenProcess, TerminateProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE};

    const STILL_ACTIVE: u32 = 259;

    fn created(pid: u32) -> u64 {
        unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if h.is_null() {
                return 0;
            }
            let z = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
            let (mut c, mut e, mut k, mut u) = (z, z, z, z);
            let ok = GetProcessTimes(h, &mut c, &mut e, &mut k, &mut u);
            CloseHandle(h);
            if ok == 0 {
                0
            } else {
                ((c.dwHighDateTime as u64) << 32) | c.dwLowDateTime as u64
            }
        }
    }

    pub fn rows() -> Option<HashMap<u32, Row>> {
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap == INVALID_HANDLE_VALUE || snap.is_null() {
                return None;
            }
            let mut out = HashMap::new();
            let mut e: PROCESSENTRY32W = std::mem::zeroed();
            e.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
            let mut ok = Process32FirstW(snap, &mut e);
            while ok != 0 {
                out.insert(e.th32ProcessID, Row { ppid: e.th32ParentProcessID, created: created(e.th32ProcessID) });
                ok = Process32NextW(snap, &mut e);
            }
            CloseHandle(snap);
            (!out.is_empty()).then_some(out)
        }
    }

    pub fn is_alive(pid: u32) -> bool {
        unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if h.is_null() {
                return GetLastError() == ERROR_ACCESS_DENIED;
            }
            let mut code = 0u32;
            let ok = GetExitCodeProcess(h, &mut code);
            CloseHandle(h);
            ok != 0 && code == STILL_ACTIVE
        }
    }

    pub fn hard_kill(pid: u32) {
        unsafe {
            let h = OpenProcess(PROCESS_TERMINATE, 0, pid);
            if !h.is_null() {
                TerminateProcess(h, 1);
                CloseHandle(h);
            }
        }
    }
}

#[cfg(not(windows))]
mod sys {
    use super::Row;
    use std::collections::HashMap;
    pub fn rows() -> Option<HashMap<u32, Row>> {
        let mut out = HashMap::new();
        for e in std::fs::read_dir("/proc").ok()?.flatten() {
            let Ok(pid) = e.file_name().to_string_lossy().parse::<u32>() else { continue };
            let Ok(stat) = std::fs::read_to_string(e.path().join("stat")) else { continue };
            let after = stat.rsplit_once(')').map(|x| x.1).unwrap_or("");
            let f: Vec<&str> = after.split_whitespace().collect();
            let ppid = f.get(1).and_then(|x| x.parse().ok()).unwrap_or(0);
            let created = f.get(19).and_then(|x| x.parse().ok()).unwrap_or(0);
            out.insert(pid, Row { ppid, created });
        }
        (!out.is_empty()).then_some(out)
    }
    pub fn is_alive(pid: u32) -> bool {
        std::path::Path::new(&format!("/proc/{pid}")).exists()
    }
    pub fn hard_kill(pid: u32) {
        let _ = std::fs::metadata(format!("/proc/{pid}")); // best effort only: orbyte_core::process::kill_tree does the work
    }
}

pub use sys::is_alive;

/// pid → { parent pid, creation time } for every process; `None` when the read failed.
pub fn process_rows() -> Option<HashMap<u32, Row>> {
    sys::rows()
}

/// pid → parent, dropping stale parent links (a "parent" that started after the child is a reused pid).
pub fn table_from_rows(rows: &HashMap<u32, Row>) -> HashMap<u32, u32> {
    rows.iter()
        .map(|(&pid, r)| {
            let stale = rows.get(&r.ppid).map(|p| p.created > 0 && r.created > 0 && p.created > r.created).unwrap_or(false);
            (pid, if stale { pid } else { r.ppid })
        })
        .collect()
}

pub fn process_table() -> HashMap<u32, u32> {
    process_rows().map(|r| table_from_rows(&r)).unwrap_or_default()
}

/// All descendants of pid (not including pid).
pub fn descendants(pid: u32, table: &HashMap<u32, u32>) -> Vec<u32> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for (&c, &p) in table {
        if c != p {
            children.entry(p).or_default().push(c);
        }
    }
    let mut out = vec![];
    let mut queue = std::collections::VecDeque::from([pid]);
    while let Some(q) = queue.pop_front() {
        for &c in children.get(&q).map(Vec::as_slice).unwrap_or(&[]) {
            if !out.contains(&c) && c != pid {
                out.push(c);
                queue.push_back(c);
            }
        }
    }
    out
}

const SWEEP_ROUNDS: usize = 8;
const SWEEP_QUIET_READS: usize = 2;

async fn read_rows() -> Option<HashMap<u32, Row>> {
    tokio::task::spawn_blocking(process_rows).await.ok().flatten()
}

/// Kill pid and its whole tree, then verify (R6, P2-6). Returns PIDs still alive afterwards.
pub async fn kill_tree(pid: u32, extra_snapshot: &[u32]) -> Vec<u32> {
    let first_rows = read_rows().await;
    let mut targets: HashSet<u32> = HashSet::from([pid]);
    if let Some(r) = &first_rows {
        targets.extend(descendants(pid, &table_from_rows(r)));
    }
    targets.extend(extra_snapshot.iter().copied());
    let mut born: HashMap<u32, u64> = HashMap::new();
    let note = |born: &mut HashMap<u32, u64>, p: u32, rows: &HashMap<u32, Row>| {
        born.entry(p).or_insert_with(|| rows.get(&p).map(|r| r.created).unwrap_or(0));
    };
    if let Some(r) = &first_rows {
        for &p in &targets {
            note(&mut born, p, r);
        }
    }
    let hard_kill = |p: u32| {
        if is_alive(p) {
            sys::hard_kill(p);
        }
    };
    orbyte_core::process::kill_tree(pid).await;
    targets.iter().copied().for_each(hard_kill);
    let mut quiet = 0;
    for _ in 0..SWEEP_ROUNDS {
        let Some(rows) = read_rows().await else {
            tokio::time::sleep(Duration::from_millis(200)).await;
            continue;
        };
        let now = table_from_rows(&rows);
        let orphans: Vec<u32> = now
            .iter()
            .filter(|(c, p)| c != p && targets.contains(p) && !targets.contains(c) && rows.get(c).map(|r| r.created).unwrap_or(0) >= *born.get(p).unwrap_or(&0))
            .map(|(c, _)| *c)
            .collect();
        if orphans.is_empty() {
            quiet += 1;
            if quiet > SWEEP_QUIET_READS {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
            continue;
        }
        quiet = 0;
        for c in orphans {
            for p in std::iter::once(c).chain(descendants(c, &now)) {
                targets.insert(p);
                note(&mut born, p, &rows);
                hard_kill(p);
            }
        }
    }
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut alive: Vec<u32> = targets.iter().copied().filter(|&p| is_alive(p)).collect();
    while !alive.is_empty() && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(50)).await;
        alive.retain(|&p| is_alive(p));
    }
    if alive.is_empty() {
        return alive;
    }
    // A pid that is "alive" may already belong to a new process: only one with the start time the target had counts.
    match read_rows().await {
        Some(last) => alive.into_iter().filter(|p| !last.contains_key(p) || born.get(p).copied().unwrap_or(0) == 0 || last[p].created == born[p]).collect(),
        None => alive,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn descendants_and_stale_links() {
        let rows = HashMap::from([
            (1, Row { ppid: 0, created: 10 }),
            (2, Row { ppid: 1, created: 20 }),
            (3, Row { ppid: 2, created: 30 }),
            (4, Row { ppid: 1, created: 5 }), // its "parent" 1 started later: a reused pid, not a child
        ]);
        let t = table_from_rows(&rows);
        let mut d = descendants(1, &t);
        d.sort();
        assert_eq!(d, vec![2, 3]);
    }

    #[test]
    fn reads_own_process() {
        let t = process_table();
        assert!(t.contains_key(&std::process::id()));
        assert!(is_alive(std::process::id()));
    }
}
