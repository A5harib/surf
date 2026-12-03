//! `surf profile`: native port of src/profiles.js, same output and errors.
//!   surf profile [list] | use <name> | new <name> [--from <name>] | rename <old> <new> | rm <name> --yes | path [name]

use crate::daemon::Daemon;
use crate::gen;
use crate::paths::{base_dir, env_nonempty, is_ws, profile_home, profile_name, project_profile, valid_name, Res};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::thread::sleep;
use std::time::Duration;

pub const USAGE: &str = "usage:
  surf profile                      list profiles, * marks the one in use
  surf profile use <name>           make <name> the default for every surf call
  surf profile new <name> [--from <name>]   create one, optionally copying logins from another
  surf profile rename <old> <new>
  surf profile rm <name> --yes      delete a profile and its saved logins
  surf profile path [name]          print where a profile lives
  surf --profile <name> <command>   use a profile for one command only
";

// Chrome rebuilds these; copying them wastes time or carries another browser's locks.
const SKIP: &[&str] = &[
    "SingletonLock", "SingletonCookie", "SingletonSocket", "lockfile", "DevToolsActivePort", "Cache", "Code Cache", "GPUCache",
    "GrShaderCache", "ShaderCache", "DawnCache", "DawnGraphiteCache", "DawnWebGPUCache", "Crashpad", "component_crx_cache",
    "BrowserMetrics", "optimization_guide_model_store", "Safe Browsing",
];

// Words the client itself handles that are not in the spec.
const CLIENT_WORDS: &[&str] = &["doctor", "auth", "snapshot", "shot", "ss", "key", "dblclick", "rightclick", "headed", "headless"];

pub enum Outcome {
    Done(String),
    /// Not a subcommand this port knows: hand the raw argv to profiles.js.
    Delegate,
    Usage,
}

pub fn names() -> Vec<String> {
    let mut list: Vec<String> = fs::read_dir(base_dir().join("profiles"))
        .map(|rd| {
            rd.flatten()
                .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
                .filter_map(|e| e.file_name().into_string().ok())
                .filter(|n| valid_name(n))
                .collect()
        })
        .unwrap_or_default();
    list.sort();
    list.insert(0, "default".into());
    list
}

fn exists(n: &str) -> bool {
    n == "default" || profile_home(n).exists()
}

/// `surf <name>` opens a profile, so a profile may not be named like a command.
pub fn reserved(n: &str) -> bool {
    let n = n.to_lowercase();
    gen::RESERVED_NAMES.contains(&n.as_str()) || CLIENT_WORDS.contains(&n.as_str())
}

pub fn running(n: &str) -> bool {
    Daemon::new(profile_home(n)).up().is_some()
}

fn need<'a>(n: Option<&'a String>, what: &str) -> Res<&'a str> {
    let Some(n) = n.filter(|n| !n.is_empty()) else { return Err(format!("missing {what}.\n{USAGE}")) };
    if !valid_name(n) {
        return Err(format!("bad profile name \"{n}\". Use letters, digits, dot, dash or underscore (max 40)."));
    }
    Ok(n)
}

fn need_new<'a>(n: Option<&'a String>, what: &str) -> Res<&'a str> {
    let n = need(n, what)?;
    if reserved(n) {
        return Err(format!("\"{n}\" is a surf command, so it can't be a profile name. Pick another, e.g. {n}-profile"));
    }
    Ok(n)
}

fn in_use() -> String {
    profile_name(None).unwrap_or_else(|_| "default".into())
}

fn current_path() -> std::path::PathBuf {
    base_dir().join("current")
}

fn set_current(n: &str) -> Res<()> {
    fs::create_dir_all(base_dir()).map_err(|e| e.to_string())?;
    if n == "default" {
        let _ = fs::remove_file(current_path());
        Ok(())
    } else {
        fs::write(current_path(), format!("{n}\n")).map_err(|e| e.to_string())
    }
}

fn read_current_file() -> String {
    fs::read(current_path()).map(|b| String::from_utf8_lossy(&b).trim_matches(is_ws).to_string()).unwrap_or_default()
}

fn env_profile() -> Option<String> {
    env_nonempty("SURF_PROFILE").or_else(|| env_nonempty("SURF_SESSION"))
}

fn list() -> String {
    let cur = in_use();
    let all = names();
    // Probe in parallel: each running check is a pid test plus, if alive, one /health.
    let up: Vec<bool> = std::thread::scope(|s| {
        let hs: Vec<_> = all.iter().map(|n| s.spawn(move || running(n))).collect();
        hs.into_iter().map(|h| h.join().unwrap_or(false)).collect()
    });
    let w = all.iter().map(|n| n.len()).max().unwrap_or(0);
    let mut rows: Vec<String> = all
        .iter()
        .zip(&up)
        .map(|(n, up)| {
            let mark = if *n == cur { '*' } else { ' ' };
            format!("{mark} {n:<w$}  {}  {}", if *up { "running" } else { "       " }, profile_home(n).display())
        })
        .collect();
    if let Some(env) = env_profile() {
        rows.push(format!("(SURF_PROFILE={env} is set in this shell, so it wins over \"surf profile use\")"));
    } else if let Some((n, dir)) = std::env::current_dir().ok().and_then(|d| project_profile(&d)) {
        rows.push(format!("({} picks {n} for this folder, so it wins over \"surf profile use\")", dir.join(".surf").display()));
    }
    rows.join("\n")
}

fn copy_profile(from: &Path, to: &Path) -> std::io::Result<()> {
    let meta = fs::symlink_metadata(from)?;
    if meta.is_dir() {
        fs::create_dir_all(to)?;
        for e in fs::read_dir(from)? {
            let e = e?;
            if SKIP.iter().any(|s| e.file_name() == *s) {
                continue;
            }
            copy_profile(&e.path(), &to.join(e.file_name()))?;
        }
        Ok(())
    } else if meta.file_type().is_symlink() {
        #[cfg(unix)]
        std::os::unix::fs::symlink(fs::read_link(from)?, to)?;
        Ok(())
    } else {
        fs::copy(from, to).map(|_| ())
    }
}

fn remove_with_retries(p: &Path) -> Res<()> {
    // Chrome can hold files for a moment after it exits.
    let mut last = None;
    for _ in 0..21 {
        match fs::remove_dir_all(p) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => last = Some(e),
        }
        sleep(Duration::from_millis(250));
    }
    Err(format!("could not remove {}: {}", p.display(), last.map(|e| e.to_string()).unwrap_or_default()))
}

/// Runs a profile subcommand from the argv after the command word.
pub fn run(argv: &[String]) -> Res<Outcome> {
    let mut args: Vec<String> = Vec::new();
    let mut flags: BTreeMap<String, Option<String>> = BTreeMap::new();
    let mut i = 0;
    while i < argv.len() {
        let a = &argv[i];
        if a == "--from" {
            i += 1;
            flags.insert("from".into(), argv.get(i).cloned());
        } else if let Some(f) = a.strip_prefix("--") {
            flags.insert(f.into(), None);
        } else {
            args.push(a.clone());
        }
        i += 1;
    }
    let sub = if args.is_empty() { "list".to_string() } else { args.remove(0) };
    if sub == "help" || flags.contains_key("help") {
        return Ok(Outcome::Usage);
    }
    let fname = match sub.as_str() {
        "ls" => "list",
        "switch" => "use",
        "create" | "add" => "new",
        "mv" => "rename",
        "remove" | "delete" => "rm",
        s => s,
    };
    let out = match fname {
        "list" => list(),
        "use" => {
            let n = need(args.first(), "name")?;
            if !exists(n) {
                return Err(format!("no profile \"{n}\". Create it: surf profile new {n}"));
            }
            set_current(n)?;
            match env_profile() {
                Some(env) if env != n => format!("using {n}\nnote: SURF_PROFILE={env} is set in this shell and overrides it here"),
                _ => format!("using {n}"),
            }
        }
        "new" => {
            let n = need_new(args.first(), "name")?;
            if exists(n) {
                return Err(format!("profile \"{n}\" already exists"));
            }
            let home = profile_home(n);
            if flags.contains_key("from") {
                let from = flags.get("from").cloned().flatten();
                let src = need(from.as_ref(), "--from profile")?;
                if !exists(src) {
                    return Err(format!("no profile \"{src}\" to copy from"));
                }
                // A running Chrome holds its databases open; a copy taken mid-write can come out corrupt.
                if running(src) {
                    return Err(format!("profile \"{src}\" is running. Stop it first: surf --profile {src} stop"));
                }
                let from_dir = profile_home(src).join("profile");
                fs::create_dir_all(&home).map_err(|e| e.to_string())?;
                if from_dir.exists() {
                    copy_profile(&from_dir, &home.join("profile")).map_err(|e| e.to_string())?;
                }
                format!("created {n} with the logins of {src}\nuse it: surf profile use {n}   or once: surf --profile {n} open <url>")
            } else {
                fs::create_dir_all(&home).map_err(|e| e.to_string())?;
                format!("created {n}. Sign in to sites with: surf --profile {n} show\nuse it: surf profile use {n}   or once: surf --profile {n} open <url>")
            }
        }
        "rename" => {
            let a = need(args.first(), "old name")?;
            let b = need(args.get(1), "new name")?;
            need_new(args.get(1), "new name")?;
            if a == "default" || b == "default" {
                return Err("the default profile cannot be renamed. Copy it instead: surf profile new <name> --from default".into());
            }
            if !exists(a) {
                return Err(format!("no profile \"{a}\""));
            }
            if exists(b) {
                return Err(format!("profile \"{b}\" already exists"));
            }
            if running(a) {
                return Err(format!("profile \"{a}\" is running. Stop it first: surf --profile {a} stop"));
            }
            fs::rename(profile_home(a), profile_home(b)).map_err(|e| e.to_string())?;
            if read_current_file() == a {
                set_current(b)?;
            }
            format!("renamed {a} -> {b}")
        }
        "rm" => {
            let n = need(args.first(), "name")?;
            if n == "default" {
                return Err("the default profile cannot be removed".into());
            }
            if !exists(n) {
                return Err(format!("no profile \"{n}\""));
            }
            // Agents call this too; deleting someone's logins needs an explicit yes.
            if !flags.contains_key("yes") {
                return Err(format!(
                    "this deletes profile \"{n}\" and every login saved in it ({}).\nRun again with --yes to confirm: surf profile rm {n} --yes",
                    profile_home(n).display()
                ));
            }
            let d = Daemon::new(profile_home(n));
            if let Some((st, _)) = d.up() {
                d.stop(&st, Duration::from_secs(10));
            }
            remove_with_retries(&profile_home(n))?;
            if read_current_file() == n {
                set_current("default")?;
            }
            format!("removed {n}")
        }
        "path" => match args.first() {
            Some(_) => profile_home(need(args.first(), "name")?).display().to_string(),
            None => profile_home(&in_use()).display().to_string(),
        },
        _ => return Ok(Outcome::Delegate),
    };
    Ok(Outcome::Done(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reserved_words_come_from_the_spec() {
        if gen::SPEC_GROUPS == 0 {
            return;
        }
        for w in ["open", "goto", "snap", "batch", "profile", "profiles", "mcp", "show", "headed", "doctor", "OPEN"] {
            assert!(reserved(w), "{w}");
        }
        assert!(!reserved("work") && !reserved("client-a"));
    }

    #[test]
    fn copy_skips_chrome_locks_and_caches() {
        let root = std::env::temp_dir().join(format!("surf-copy-{}", std::process::id()));
        let src = root.join("src");
        fs::create_dir_all(src.join("Default").join("Cache")).unwrap();
        fs::write(src.join("Default").join("Cookies"), "c").unwrap();
        fs::write(src.join("Default").join("Cache").join("x"), "x").unwrap();
        fs::write(src.join("lockfile"), "l").unwrap();
        copy_profile(&src, &root.join("dst")).unwrap();
        assert!(root.join("dst/Default/Cookies").exists());
        assert!(!root.join("dst/Default/Cache").exists());
        assert!(!root.join("dst/lockfile").exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn errors_match_node() {
        assert!(matches!(run(&["help".into()]), Ok(Outcome::Usage)));
        assert!(matches!(run(&["policy".into(), "x".into()]), Ok(Outcome::Delegate)));
        assert_eq!(run(&["use".into()]).err().unwrap(), format!("missing name.\n{USAGE}"));
        assert!(run(&["new".into(), "open".into()]).err().unwrap().contains("is a surf command"));
        assert!(run(&["rm".into(), "default".into()]).err().unwrap().contains("cannot be removed"));
    }
}
