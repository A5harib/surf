//! `surf doctor` and the offline `surf auth status` fallback. Each problem prints one fix line.

use crate::daemon::{disk_spec_hash, Daemon};
use crate::gen;
use crate::ipc::{self, pid_alive};
use crate::paths::{base_dir, daemon_script, env_nonempty, node, project_profile, repo_root};
use crate::profiles;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime};

#[derive(Default)]
pub struct Report {
    pub lines: Vec<String>,
    pub problems: usize,
}

impl Report {
    fn ok(&mut self, what: String) {
        self.lines.push(format!("ok    {what}"));
    }
    fn warn(&mut self, what: String, fix: String) {
        self.problems += 1;
        self.lines.push(format!("FIX   {what}\n      -> {fix}"));
    }
    fn tip(&mut self, what: String) {
        self.lines.push(format!("tip   {what}"));
    }
}

fn human(bytes: u64) -> String {
    let mb = bytes as f64 / 1_048_576.0;
    if mb >= 1024.0 { format!("{:.1} GB", mb / 1024.0) } else { format!("{mb:.0} MB") }
}

fn dir_size(p: &Path) -> u64 {
    let Ok(rd) = fs::read_dir(p) else { return 0 };
    rd.flatten()
        .map(|e| match e.file_type() {
            Ok(t) if t.is_dir() => dir_size(&e.path()),
            Ok(t) if t.is_file() => e.metadata().map(|m| m.len()).unwrap_or(0),
            _ => 0,
        })
        .sum()
}

fn on_path(exe: &str) -> bool {
    let p = Path::new(exe);
    if p.components().count() > 1 {
        return p.exists();
    }
    let exts: Vec<String> = if cfg!(windows) {
        env::var("PATHEXT").unwrap_or(".EXE;.CMD;.BAT".into()).split(';').map(|e| e.to_lowercase()).collect()
    } else {
        vec![String::new()]
    };
    env::var_os("PATH").is_some_and(|path| {
        env::split_paths(&path).any(|d| d.join(exe).is_file() || exts.iter().any(|e| d.join(format!("{exe}{e}")).is_file()))
    })
}

/// Chrome's lock files inside a profile's user-data-dir.
fn chrome_lock(home: &Path) -> Option<PathBuf> {
    let dir = home.join("profile");
    ["lockfile", "SingletonLock"].iter().map(|f| dir.join(f)).find(|p| fs::symlink_metadata(p).is_ok())
}

fn check_profile(r: &mut Report, name: &str, home: &Path, fix: bool) {
    let size = dir_size(&home.join("profile"));
    let sz = if size > 0 { format!(", {}", human(size)) } else { String::new() };
    if size > 2 * 1024 * 1024 * 1024 {
        r.warn(format!("{name}: profile is {}", human(size)), format!("stop it, then delete the Cache dirs under {}", home.join("profile").display()));
    }
    let d = Daemon::new(home.to_path_buf());
    let state_path = &d.state;
    match (fs::read(state_path).ok(), d.read()) {
        (None, _) => {
            r.ok(format!("{name}: not running{sz}"));
            // A daemon that lost its daemon.json still holds its pipe, and nothing can reach it.
            let pipe = ipc::default_pipe(home);
            let st = ipc::State { pipe: Some(pipe.clone()), token: String::new(), ..Default::default() };
            if ipc::connect(&st).is_ok() {
                r.warn(
                    format!("{name}: something listens on {pipe} but daemon.json is missing"),
                    "end the orphan `node daemon.js` process, then run surf again".into(),
                );
            }
            if let Some(lock) = chrome_lock(home) {
                r.warn(
                    format!("{name}: Chrome lock left behind with no daemon ({})", lock.display()),
                    format!("close any Chrome using {} or delete the lock file", home.join("profile").display()),
                );
            }
        }
        (Some(_), None) => r.warn(format!("{name}: daemon.json is unreadable"), format!("delete {}", state_path.display())),
        (Some(_), Some(st)) => {
            if st.pid.is_some_and(|p| !pid_alive(p)) {
                let pid = st.pid.unwrap_or(0);
                if fix && fs::remove_file(state_path).is_ok() {
                    r.ok(format!("{name}: not running{sz} (removed stale daemon.json of pid {pid})"));
                } else {
                    // This client skips it in microseconds; older clients wait 2 s on its dead port.
                    r.warn(format!("{name}: stale daemon.json, pid {pid} is gone"), "surf doctor --fix".into());
                }
                return;
            }
            let via = match (&st.pipe, st.port) {
                (Some(p), _) => format!("pipe {p}"),
                (None, Some(port)) => format!("tcp 127.0.0.1:{port}"),
                _ => "?".into(),
            };
            let t = std::time::Instant::now();
            match ipc::health(&st) {
                None => r.warn(
                    format!("{name}: daemon pid {} is alive but does not answer on {via}", st.pid.unwrap_or(0)),
                    format!("surf --profile {name} stop --force"),
                ),
                Some(h) => {
                    let ms = t.elapsed().as_secs_f64() * 1000.0;
                    let theirs = h.spec_hash.or(st.spec_hash.clone());
                    let ver = h.version.or(st.version.clone()).unwrap_or_else(|| "?".into());
                    r.ok(format!("{name}: running{sz}, pid {}, {via}, health {ms:.1} ms, version {ver}", st.pid.unwrap_or(0)));
                    if st.pipe.is_none() && cfg!(windows) {
                        r.tip(format!("{name}: daemon is on TCP; a daemon with named-pipe support starts faster and cannot hang on a stale port"));
                    }
                    match (theirs, disk_spec_hash()) {
                        (Some(t), Some(disk)) if t != disk => r.warn(
                            format!("{name}: daemon runs an older spec ({t}, disk has {disk})"),
                            format!("surf --profile {name} stop   (the next call starts fresh code; idle daemons restart on their own)"),
                        ),
                        (None, _) => r.tip(format!("{name}: daemon predates the version handshake; restart it once: surf --profile {name} stop")),
                        _ => {}
                    }
                }
            }
        }
    }
}

pub fn run(cur: &str, fix: bool) -> Report {
    let mut r = Report::default();
    let script = daemon_script();
    if script.exists() {
        r.ok(format!("daemon script {}", script.display()));
    } else {
        r.warn(format!("daemon script not found at {}", script.display()), "set SURF_DAEMON to <repo>/src/daemon.js".into());
    }
    let n = node();
    if on_path(&n.to_string_lossy()) {
        r.ok(format!("node found ({})", n.to_string_lossy()));
    } else {
        r.warn("node is not on PATH, the daemon cannot start".into(), "install Node 20+ or set SURF_NODE to node's full path".into());
    }

    // This exe vs the spec on disk.
    match disk_spec_hash() {
        Some(disk) if disk != gen::SPEC_HASH => r.warn(
            format!("this surf.exe was built from spec {}, disk has {disk}", gen::SPEC_HASH),
            "sh scripts/build-client.sh".into(),
        ),
        Some(disk) => r.ok(format!("client spec {disk} matches spec/")),
        None => r.tip("no spec/ dir next to the daemon; using the spec built into this exe".into()),
    }

    // Profiles: state, liveness, version, locks, size.
    let base = base_dir();
    for name in profiles::names() {
        let home = crate::paths::profile_home(&name);
        check_profile(&mut r, &name, &home, fix);
    }
    r.ok(format!("profile in use: {cur}"));
    if let Some((p, dir)) = env::current_dir().ok().and_then(|d| project_profile(&d)) {
        r.ok(format!("{} picks profile {p}", dir.join(".surf").display()));
        if !crate::paths::profile_home(&p).exists() && p != "default" {
            r.warn(format!(".surf names profile \"{p}\", which does not exist"), format!("surf profile new {p}"));
        }
    }

    // Logins committed to git.
    let root = repo_root();
    if base.starts_with(&root) && root.join(".git").exists() {
        let tracked = Command::new("git")
            .args(["-C", &root.to_string_lossy(), "ls-files", "--", "home"])
            .stderr(Stdio::null())
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).lines().count())
            .unwrap_or(0);
        if tracked > 0 {
            r.warn(
                format!("{tracked} files under home/ are tracked by git (cookies and logins)"),
                "git rm -r --cached home && echo home/ >> .gitignore".into(),
            );
        } else {
            r.ok("home/ is not tracked by git".into());
        }
    }

    // Shells.
    if env_nonempty("MSYSTEM").is_some() {
        if env_nonempty("MSYS_NO_PATHCONV").is_some() {
            r.ok("Git Bash with MSYS_NO_PATHCONV set".into());
        } else {
            r.tip("Git Bash rewrites /paths; surf undoes it for --url, --path, --filter and open, or set MSYS_NO_PATHCONV=1".into());
        }
    } else if cfg!(windows) {
        r.tip("PowerShell 5.1 strips quotes inside JS: use  surf eval --file x.js  or pipe it:  Get-Content x.js | surf eval -".into());
    }
    r
}

/// `auth status` with no daemon: report what is on disk without starting Chrome.
pub fn auth_offline(name: &str, home: &Path) -> String {
    let dir = home.join("profile");
    let db = [dir.join("Default").join("Network").join("Cookies"), dir.join("Default").join("Cookies")]
        .into_iter()
        .find(|p| p.is_file());
    let mut out = format!("browser: not running (offline check, nothing started)\nprofile: {name}\n");
    let Some(db) = db else {
        out += "cookies: none yet. Sign in with: surf show";
        return out;
    };
    let meta = fs::metadata(&db).ok();
    let sqlite = fs::read(&db).ok().is_some_and(|b| b.starts_with(b"SQLite format 3\0"));
    let age = meta.as_ref().and_then(|m| m.modified().ok()).and_then(|t| SystemTime::now().duration_since(t).ok());
    out += &format!(
        "cookies: {} ({}{}), updated {}\n",
        db.display(),
        match meta.map(|m| m.len()).unwrap_or(0) {
            n if n < 1_048_576 => "<1 MB".to_string(),
            n => human(n),
        },
        if sqlite { "" } else { ", not a readable SQLite file" },
        age.map(ago).unwrap_or_else(|| "?".into())
    );
    out += "per-site login state needs the browser: surf auth status runs live once surf is running";
    out
}

fn ago(d: Duration) -> String {
    let s = d.as_secs();
    match s {
        0..=89 => "just now".into(),
        90..=5399 => format!("{} min ago", s / 60),
        5400..=129_599 => format!("{} h ago", s / 3600),
        _ => format!("{} days ago", s / 86400),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn report_counts_problems() {
        let mut r = Report::default();
        r.ok("a".into());
        r.warn("b".into(), "do c".into());
        r.tip("d".into());
        assert_eq!(r.problems, 1);
        assert!(r.lines[1].contains("-> do c"));
    }

    #[test]
    fn offline_auth_reads_files_only() {
        let home = std::env::temp_dir().join(format!("surf-auth-{}", std::process::id()));
        assert!(auth_offline("x", &home).contains("cookies: none yet"));
        let net = home.join("profile").join("Default").join("Network");
        fs::create_dir_all(&net).unwrap();
        fs::write(net.join("Cookies"), b"SQLite format 3\0rest").unwrap();
        let out = auth_offline("x", &home);
        assert!(out.contains("updated just now") && !out.contains("not a readable"), "{out}");
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn sizes_and_ages() {
        assert_eq!(human(3 * 1024 * 1024 * 1024), "3.0 GB");
        assert_eq!(human(5 * 1_048_576), "5 MB");
        assert_eq!(ago(Duration::from_secs(7200)), "2 h ago");
        assert!(on_path(if cfg!(windows) { "cmd" } else { "sh" }));
        assert!(!on_path("surely-not-a-real-binary-xyz"));
    }
}
