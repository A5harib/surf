//! Starting, finding, restarting and calling a profile's daemon.

use crate::gen;
use crate::ipc::{self, State};
use crate::paths::{daemon_script, installed_version, node, spec_dir, Res};
use crate::spec;
use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread::sleep;
use std::time::{Duration, Instant};

pub struct Daemon {
    pub home: PathBuf,
    pub state: PathBuf,
}

impl Daemon {
    pub fn new(home: PathBuf) -> Self {
        let state = home.join("daemon.json");
        Daemon { home, state }
    }

    pub fn read(&self) -> Option<State> {
        ipc::read_state(&self.state)
    }

    /// The state of a daemon that answers /health. A dead pid answers "no" in one syscall.
    pub fn up(&self) -> Option<(State, ipc::Health)> {
        let st = self.read()?;
        let h = ipc::health(&st)?;
        Some((st, h))
    }

    /// Posts commands. Skips a separate health probe: a refused connection or a 403 means nothing
    /// ran, so only then do we pay for the slow start-up path.
    pub fn send(&self, cmds: &[Value], agent: &str) -> Res<Value> {
        let body = if agent.is_empty() { json!({ "cmds": cmds }) } else { json!({ "cmds": cmds, "agent": agent }) }.to_string();
        let deadline = run_deadline(cmds);
        let post = |st: &State, c: ipc::Conn| {
            ipc::exchange(c, st, "POST", "/run", Some(&body), deadline).map_err(|e| post_error(&e, deadline, agent))
        };
        let first = cmds.first().and_then(|c| c["cmd"].as_str()).unwrap_or("");
        let mut reply = None;
        if let Some(st) = self.read() {
            let restarted = !matches!(first, "stop" | "done" | "status") && self.restart_if_stale(&st);
            if !restarted {
                if let Ok(c) = ipc::connect(&st) {
                    reply = Some(post(&st, c)?).filter(|(status, _)| *status != 403);
                }
            }
        }
        let (status, bytes) = match reply {
            Some(r) => r,
            None => {
                let st = self.ensure(first == "show")?;
                let c = ipc::connect(&st).map_err(|e| format!("could not reach the daemon: {e}"))?;
                post(&st, c)?
            }
        };
        if status != 200 {
            return Err(format!("daemon refused the request (HTTP {status})"));
        }
        let malformed = || "daemon sent a malformed reply, see daemon.log".to_string();
        let reply: Value = serde_json::from_slice(&bytes).map_err(|_| malformed())?;
        reply["results"].is_array().then_some(reply).ok_or_else(malformed)
    }

    /// Returns a healthy daemon, starting one if needed.
    pub fn ensure(&self, lazy: bool) -> Res<State> {
        if let Some((st, _)) = self.up() {
            return Ok(st);
        }
        fs::create_dir_all(&self.home).map_err(|e| e.to_string())?;
        let log = self.home.join("daemon.log");
        spawn(&self.home, &log, lazy)?;
        let deadline = Instant::now() + Duration::from_secs(15);
        while Instant::now() < deadline {
            sleep(Duration::from_millis(10));
            if let Some((st, _)) = self.up() {
                return Ok(st);
            }
        }
        Err(format!("daemon did not start within 15s, see {}", log.display()))
    }

    /// A daemon that loaded a different spec than the one on disk runs old code. If it is idle,
    /// stop it so the next call starts a fresh one. Returns true when it was stopped.
    fn restart_if_stale(&self, st: &State) -> bool {
        // An update put a new version in place while this one kept running.
        if let Some(ours) = installed_version() {
            return st.version.as_deref() != Some(ours)
                && ipc::health(st).is_some_and(|h| h.idle == Some(true))
                && self.stop(st, Duration::from_secs(5));
        }
        // Fast path: same spec as this exe, no disk read. Otherwise the disk decides: if only this
        // exe is stale, a restart would not help and would repeat on every call.
        let Some(theirs) = st.spec_hash.as_deref() else { return false };
        if theirs == gen::SPEC_HASH || disk_spec_hash().is_none_or(|disk| disk == theirs) {
            return false;
        }
        match ipc::health(st) {
            Some(h) if h.idle == Some(true) && h.spec_hash.as_deref() == Some(theirs) => self.stop(st, Duration::from_secs(5)),
            _ => false,
        }
    }

    /// Asks the daemon to stop and waits for its pid to exit.
    pub fn stop(&self, st: &State, wait: Duration) -> bool {
        let body = json!({ "cmds": [{ "cmd": "stop", "args": [], "flags": {} }] }).to_string();
        let Ok(c) = ipc::connect(st) else { return true };
        if ipc::exchange(c, st, "POST", "/run", Some(&body), Duration::from_secs(20)).is_err() {
            return false;
        }
        let until = Instant::now() + wait;
        while Instant::now() < until {
            if !ipc::maybe_alive(st) || st.pid.is_none() && ipc::health(st).is_none() {
                return true;
            }
            sleep(Duration::from_millis(25));
        }
        false
    }
}

/// Hash of spec/ next to the daemon on disk, or None when there is no spec dir.
pub fn disk_spec_hash() -> Option<String> {
    let groups = spec::load_groups(&spec_dir());
    (!groups.is_empty()).then(|| spec::hash(&groups))
}

fn post_error(e: &io::Error, deadline: Duration, agent: &str) -> String {
    if e.kind() == io::ErrorKind::TimedOut {
        let who = if agent.is_empty() { "surf kill-agent <id>".to_string() } else { format!("surf kill-agent {agent}") };
        return format!(
            "no reply from the daemon after {}s, it looks stuck. Free it with: {who}, or restart it: surf stop --force",
            deadline.as_secs()
        );
    }
    format!("lost the connection to the daemon: {e}")
}

/// How long one /run may take before the client gives up: each command's own budget plus 15 s.
/// A budget is its --timeout (ms) or a wait's ms, at least 60 s; handoff and show wait for a
/// person, so --timeout is seconds there and the default is 600 s.
pub fn run_deadline(cmds: &[Value]) -> Duration {
    let num = |v: &Value| v.as_str().and_then(|s| s.trim().parse::<f64>().ok()).filter(|n| n.is_finite() && *n > 0.0);
    let budget = |c: &Value| -> u64 {
        let t = num(&c["flags"]["timeout"]);
        match crate::args::canonical(c["cmd"].as_str().unwrap_or("")) {
            "handoff" | "show" => t.map_or(600_000, |s| (s * 1000.0) as u64),
            cmd => {
                let mut ms = 60_000u64.max(t.unwrap_or(0.0) as u64);
                if cmd == "wait" {
                    ms = ms.max(num(&c["args"][0]).unwrap_or(0.0) as u64);
                }
                ms
            }
        }
    };
    let total = cmds.iter().map(budget).fold(0u64, u64::saturating_add);
    Duration::from_millis(total.saturating_add(15_000))
}

fn spawn(home: &Path, log: &Path, lazy: bool) -> Res<()> {
    let script = daemon_script();
    if !script.exists() {
        return Err(format!("daemon script not found at {}", script.display()));
    }
    let log_file = OpenOptions::new().create(true).append(true).open(log).map_err(|e| e.to_string())?;
    let log_err = log_file.try_clone().map_err(|e| e.to_string())?;
    let mut cmd = Command::new(node());
    cmd.arg("--max-semi-space-size=2")
        .arg(script)
        .env("SURF_HOME", home)
        .env("SURF_SESSION", "")
        .env("SURF_PROFILE", "")
        .stdin(Stdio::null())
        .stdout(log_file)
        .stderr(log_err);
    if lazy {
        cmd.env("SURF_LAZY", "1"); // `show` replaces headless Chrome at once, so do not boot it
    }
    detach(&mut cmd);
    cmd.spawn().map(|_| ()).map_err(|e| format!("could not start node: {e}"))
}

#[cfg(windows)]
fn detach(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetStdHandle(id: u32) -> isize;
        fn SetHandleInformation(handle: isize, mask: u32, flags: u32) -> i32;
    }
    // CreateProcess inherits every inheritable handle, including our stdout pipe. The daemon
    // would then hold the caller's `$(surf ...)` open forever, so make the std handles private.
    for id in [-10i32, -11, -12] {
        unsafe {
            let h = GetStdHandle(id as u32);
            if h != 0 && h != -1 {
                SetHandleInformation(h, 1, 0); // HANDLE_FLAG_INHERIT off
            }
        }
    }
    const DETACHED_PROCESS: u32 = 0x8;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x200;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn detach(cmd: &mut Command) {
    use std::os::unix::process::CommandExt;
    cmd.process_group(0);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deadlines() {
        let c = |cmd: &str, args: Value, flags: Value| json!({ "cmd": cmd, "args": args, "flags": flags });
        assert_eq!(run_deadline(&[c("snap", json!([]), json!({}))]), Duration::from_secs(75));
        assert_eq!(run_deadline(&[c("click", json!(["@e1"]), json!({"timeout": "5000"}))]), Duration::from_secs(75));
        assert_eq!(run_deadline(&[c("wait", json!(["120000"]), json!({}))]), Duration::from_secs(135));
        assert_eq!(run_deadline(&[c("open", json!(["x"]), json!({"timeout": "90000"}))]), Duration::from_secs(105));
        assert_eq!(run_deadline(&[c("handoff", json!([]), json!({}))]), Duration::from_secs(615));
        assert_eq!(run_deadline(&[c("handoff", json!([]), json!({"timeout": "30"}))]), Duration::from_secs(45));
        assert_eq!(run_deadline(&[c("headed", json!([]), json!({}))]), Duration::from_secs(615), "aliases count");
        assert_eq!(run_deadline(&[c("snap", json!([]), json!({})), c("snap", json!([]), json!({}))]), Duration::from_secs(135));
    }
}
