//! Ends the owner in order when a terminal or service manager signals it.
//!
//! The ACP SDK runs the agent in its own process group, so a signal meant for
//! the owner never reaches the agent, and dying from one runs no destructors.
//! Without this the agent and its tools would go on working with nobody
//! attached, and a turn that was running could not be resumed.

use std::{
    io::{self, Read},
    os::{fd::AsRawFd, unix::net::UnixStream},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicI32, Ordering},
        Arc, OnceLock,
    },
    thread,
    time::{Duration, Instant},
};

use libc::{c_int, pid_t};

use super::Owner;

const SIGNALS: [c_int; 3] = [libc::SIGHUP, libc::SIGINT, libc::SIGTERM];
/// How long the agent may take to confirm that it stopped the running turn.
const STOP_LIMIT: Duration = Duration::from_secs(5);
/// How long the agent may take to exit after SIGTERM before it is killed.
const EXIT_LIMIT: Duration = Duration::from_secs(1);
/// How long the rest of the owner may take to record and report the outcome.
const SETTLE_LIMIT: Duration = Duration::from_secs(1);
const POLL: Duration = Duration::from_millis(20);

static WAKE: AtomicI32 = AtomicI32::new(-1);
static STOPPING: AtomicBool = AtomicBool::new(false);
static FINISHED: AtomicBool = AtomicBool::new(false);

/// Only passes the signal on: little else is allowed inside a handler.
extern "C" fn on_signal(signal: c_int) {
    let byte = signal as u8;
    // SAFETY: `write` is async-signal-safe and the descriptor is never closed.
    // It does not block, so it can only fail when a signal is already waiting.
    // Handlers must leave `errno` as they found it.
    unsafe {
        let errno = errno_location();
        let saved = *errno;
        libc::write(WAKE.load(Ordering::Relaxed), (&raw const byte).cast(), 1);
        *errno = saved;
    }
}

unsafe fn errno_location() -> *mut c_int {
    #[cfg(target_os = "macos")]
    return libc::__error();
    #[cfg(not(target_os = "macos"))]
    return libc::__errno_location();
}

/// Starts watching for signals. Call before the agent starts, so there is no
/// moment at which it could be left behind. `owner` is set once it is serving.
pub fn watch(owner: Arc<OnceLock<Arc<Owner>>>, socket: PathBuf) -> io::Result<()> {
    let (mut signals, wake) = UnixStream::pair()?;
    wake.set_nonblocking(true)?;
    WAKE.store(wake.as_raw_fd(), Ordering::Relaxed);
    // The handler uses it for as long as the process lives.
    std::mem::forget(wake);
    thread::Builder::new()
        .name("rat-owner-signals".into())
        .spawn(move || {
            let mut signal = [0];
            if signals.read_exact(&mut signal).is_err() {
                return;
            }
            STOPPING.store(true, Ordering::Release);
            shut_down(owner.get(), &socket);
            die_from(c_int::from(signal[0]));
        })?;
    for signal in SIGNALS {
        handle(signal)?;
    }
    Ok(())
}

fn handle(signal: c_int) -> io::Result<()> {
    // SAFETY: both structs are plain data, and the handler is async-signal-safe.
    unsafe {
        let mut current: libc::sigaction = std::mem::zeroed();
        if libc::sigaction(signal, std::ptr::null(), &mut current) != 0 {
            return Err(io::Error::last_os_error());
        }
        // `nohup` ignores SIGHUP so that the owner outlives its terminal.
        if current.sa_sigaction == libc::SIG_IGN {
            return Ok(());
        }
        let mut action: libc::sigaction = std::mem::zeroed();
        action.sa_sigaction = on_signal as extern "C" fn(c_int) as libc::sighandler_t;
        action.sa_flags = libc::SA_RESTART;
        libc::sigemptyset(&mut action.sa_mask);
        if libc::sigaction(signal, &action, std::ptr::null_mut()) != 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

/// The owner is about to exit by itself. If a signal got there first, this
/// waits for the shutdown to end the process, so the agent is not left behind.
pub fn finished() {
    FINISHED.store(true, Ordering::Release);
    while STOPPING.load(Ordering::Acquire) {
        thread::park();
    }
}

fn shut_down(owner: Option<&Arc<Owner>>, socket: &PathBuf) {
    // Holding this lock refuses new prompts for the rest of the process's life.
    let submission = owner.and_then(|owner| {
        let mut asked = false;
        wait_for(STOP_LIMIT, || {
            if let Ok(lock) = owner.submission.try_lock() {
                return Some(lock);
            }
            asked = asked || stop_turn(owner);
            None
        })
    });
    // From here on a client that connects should see that the owner is gone.
    let _ = std::fs::remove_file(socket);
    end_agent();
    match owner {
        Some(owner) => {
            // Losing its agent ends a turn that would not stop.
            let _submission =
                submission.or_else(|| wait_for(SETTLE_LIMIT, || owner.submission.try_lock().ok()));
            // Whoever sent the turn is still waiting to hear how it ended.
            wait_for(SETTLE_LIMIT, || {
                (owner.replies.load(Ordering::Acquire) == 0).then_some(())
            });
        }
        // A start that fails cleans up after itself, so the directory can be
        // used again. The agent may only have been launched just now.
        None => {
            wait_for(SETTLE_LIMIT, || {
                signal_groups(&agent_groups(), libc::SIGKILL);
                FINISHED.load(Ordering::Acquire).then_some(())
            });
        }
    }
}

fn wait_for<T>(limit: Duration, mut check: impl FnMut() -> Option<T>) -> Option<T> {
    let deadline = Instant::now() + limit;
    loop {
        let value = check();
        if value.is_some() || Instant::now() >= deadline {
            return value;
        }
        thread::sleep(POLL);
    }
}

/// Asks the agent to stop the running turn. False if there is none to stop yet.
fn stop_turn(owner: &Owner) -> bool {
    if !owner.interaction.is_active() {
        return false;
    }
    let Ok(live) = owner.interaction.snapshot(None, 0) else {
        return false;
    };
    let turn = &live["turn"];
    turn["stopping"] == true
        || turn["id"]
            .as_str()
            .is_some_and(|id| owner.interaction.stop(id).is_ok())
}

/// Ends the agent and whatever it runs, by force if it does not comply.
fn end_agent() {
    let groups = agent_groups();
    signal_groups(&groups, libc::SIGTERM);
    wait_for(EXIT_LIMIT, || {
        // SAFETY: signal 0 only asks whether the group still exists.
        let gone = groups
            .iter()
            .all(|&group| unsafe { libc::killpg(group, 0) } != 0);
        gone.then_some(())
    });
    signal_groups(&groups, libc::SIGKILL);
}

fn signal_groups(groups: &[pid_t], signal: c_int) {
    for &group in groups {
        // SAFETY: plain system call. A group that is already gone is an error
        // that needs no handling.
        unsafe { libc::killpg(group, signal) };
    }
}

/// The process groups led by this process's children. Only the agent has one:
/// the owner's other children, short `rex` calls, stay in the owner's group.
fn agent_groups() -> Vec<pid_t> {
    children()
        .into_iter()
        // SAFETY: plain system call.
        .filter(|&child| child > 1 && unsafe { libc::getpgid(child) } == child)
        .collect()
}

#[cfg(target_os = "macos")]
fn children() -> Vec<pid_t> {
    let mut pids: Vec<pid_t> = vec![0; 256];
    // SAFETY: the buffer is as long as stated.
    unsafe {
        libc::proc_listchildpids(
            libc::getpid(),
            pids.as_mut_ptr().cast(),
            std::mem::size_of_val(pids.as_slice()) as c_int,
        );
    }
    pids.retain(|&pid| pid > 0);
    pids
}

#[cfg(not(target_os = "macos"))]
fn children() -> Vec<pid_t> {
    let own = std::process::id().to_string();
    let Ok(processes) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    processes
        .flatten()
        .filter_map(|entry| {
            let pid = entry.file_name().to_str()?.parse().ok()?;
            let stat = std::fs::read(entry.path().join("stat")).ok()?;
            (parent_pid(&stat)? == own.as_bytes()).then_some(pid)
        })
        .collect()
}

/// The fourth field of `/proc/PID/stat`. The second is a program name in
/// parentheses, which can itself contain spaces and parentheses.
#[cfg(any(test, not(target_os = "macos")))]
fn parent_pid(stat: &[u8]) -> Option<&[u8]> {
    let name_end = stat.iter().rposition(|&byte| byte == b')')?;
    stat[name_end + 1..]
        .split(|&byte| byte == b' ')
        .filter(|field| !field.is_empty())
        .nth(1)
}

/// Ends the process the way the signal would have, so whoever sent it or waits
/// for the owner sees the usual status.
fn die_from(signal: c_int) -> ! {
    // SAFETY: plain system calls that restore the default action.
    unsafe {
        libc::signal(signal, libc::SIG_DFL);
        libc::raise(signal);
    }
    std::process::exit(128 + signal)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parent_pid_is_read_past_any_program_name() {
        assert_eq!(parent_pid(b"12 (sh) S 7 12 12 0"), Some(&b"7"[..]));
        assert_eq!(parent_pid(b"12 (a) R 99 (b) S 7 12 12"), Some(&b"7"[..]));
        assert_eq!(parent_pid(b"garbage"), None);
    }

    #[test]
    fn only_children_that_lead_a_group_count_as_the_agent() {
        use std::{os::unix::process::CommandExt, process::Command};

        let mut leader = Command::new("sleep")
            .arg("30")
            .process_group(0)
            .spawn()
            .unwrap();
        let mut member = Command::new("sleep").arg("30").spawn().unwrap();
        let groups = agent_groups();
        let _ = leader.kill();
        let _ = member.kill();
        let _ = leader.wait();
        let _ = member.wait();
        assert!(groups.contains(&(leader.id() as pid_t)));
        assert!(!groups.contains(&(member.id() as pid_t)));
    }
}
