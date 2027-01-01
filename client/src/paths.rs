//! Where things live: the base dir, profiles, the daemon script, and which profile a call uses.

use crate::gen;
use serde_json::Value;
use std::env;
use std::fs;
use std::path::{Component, Path, PathBuf};

pub type Res<T> = Result<T, String>;

pub fn env_nonempty(name: &str) -> Option<String> {
    env::var(name).ok().filter(|v| !v.is_empty())
}

// JS `\s` and `String.prototype.trim` treat U+FEFF as space and U+0085 as not; Rust is the reverse.
pub fn is_ws(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
        | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

pub fn os_user_home() -> PathBuf {
    if cfg!(windows) {
        if let Some(local) = env_nonempty("LOCALAPPDATA") {
            return PathBuf::from(local).join("surf");
        }
        if let Some(up) = env_nonempty("USERPROFILE") {
            return PathBuf::from(up).join(".surf");
        }
    } else {
        if let Some(xdg) = env_nonempty("XDG_DATA_HOME") {
            return PathBuf::from(xdg).join("surf");
        }
        if let Some(home) = env_nonempty("HOME") {
            return PathBuf::from(home).join(".surf");
        }
    }
    repo_home()
}

pub fn base_dir() -> PathBuf {
    if let Some(h) = env_nonempty("SURF_HOME") {
        return PathBuf::from(h);
    }
    let user_dir = os_user_home();
    if user_dir.exists() {
        return user_dir;
    }
    let legacy = repo_home();
    if legacy.join("profiles").exists() || legacy.join("profile").exists() {
        return legacy;
    }
    user_dir
}

/// Same as `REPO_HOME` in src/paths.js: `<repo>/home`, next to the daemon's src/.
/// Canonicalize first: the install puts a junction `~/.local/src` -> `<repo>/src`.
fn repo_home() -> PathBuf {
    clean(repo_root().join("home"))
}

pub fn repo_root() -> PathBuf {
    let script = locate_daemon();
    let real = fs::canonicalize(&script).unwrap_or(script);
    let real = match real.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
        Some(s) => PathBuf::from(s),
        None => real,
    };
    clean(real.join("..").join(".."))
}

pub fn spec_dir() -> PathBuf {
    clean(daemon_script().join("..").join("..").join("spec"))
}

/// Same as `NAME_RE` in src/client.js: /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.
pub fn valid_name(n: &str) -> bool {
    let mut chars = n.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && n.len() <= 40
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// Same as `agentName` in src/client.js: --agent, then SURF_AGENT, else no id (the shared current tab).
pub fn agent_name(flag: Option<&Value>) -> Res<String> {
    let n = match flag {
        Some(Value::Bool(true)) => return Err("--agent needs a name, e.g. --agent research".into()),
        Some(Value::String(s)) if !s.is_empty() => s.clone(),
        _ => env_nonempty("SURF_AGENT").unwrap_or_default(),
    };
    if !n.is_empty() && !valid_name(&n) {
        return Err(format!("bad agent name \"{n}\". Use letters, digits, dot, dash or underscore (max 40)."));
    }
    Ok(n)
}

/// `profile=<name>` from a `.surf` file. `#` starts a comment; blank lines are skipped.
pub fn parse_dot_surf(text: &str) -> Option<String> {
    for line in text.lines() {
        let line = line.split('#').next().unwrap_or("").trim_matches(is_ws);
        let Some((k, v)) = line.split_once('=') else { continue };
        let v = v.trim_matches(is_ws).trim_matches(|c| c == '"' || c == '\'');
        if k.trim_matches(is_ws) == "profile" && !v.is_empty() {
            return Some(v.to_string());
        }
    }
    None
}

/// The nearest `.surf` file at or above `start` that names a profile, and the dir it is in.
pub fn project_profile(start: &Path) -> Option<(String, PathBuf)> {
    start.ancestors().find_map(|dir| {
        let f = dir.join(".surf");
        let name = f.is_file().then(|| fs::read_to_string(&f).ok()).flatten().and_then(|t| parse_dot_surf(&t))?;
        Some((name, dir.to_path_buf()))
    })
}

fn current_file() -> Option<String> {
    let text = fs::read(base_dir().join("current")).ok()?;
    Some(String::from_utf8_lossy(&text).trim_matches(is_ws).to_string()).filter(|t| !t.is_empty())
}

/// --profile/--session, SURF_PROFILE, SURF_SESSION, the nearest `.surf`, `<base>/current`, "default".
pub fn profile_name(flag: Option<&Value>) -> Res<String> {
    let from_flag = match flag {
        Some(Value::Bool(true)) => return Err("--profile needs a name, e.g. --profile work".into()),
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => None,
    };
    let name = from_flag
        .or_else(|| env_nonempty("SURF_PROFILE"))
        .or_else(|| env_nonempty("SURF_SESSION"))
        .or_else(|| project_profile(&env::current_dir().ok()?).map(|(n, _)| n))
        .or_else(current_file)
        .unwrap_or_else(|| "default".into());
    if valid_name(&name) {
        Ok(name)
    } else {
        Err(format!("bad profile name \"{name}\". Use letters, digits, dot, dash or underscore (max 40)."))
    }
}

/// "default" is the base dir itself, anything else is `<base>/profiles/<name>`.
pub fn profile_home(name: &str) -> PathBuf {
    let base = base_dir();
    if name == "default" {
        return base;
    }
    let joined = base.join("profiles").join(name);
    // path.join normalizes separators on Windows; mirror it so printed paths match.
    if cfg!(windows) { clean(PathBuf::from(joined.to_string_lossy().replace('/', "\\"))) } else { clean(joined) }
}

/// Resolves `..` lexically, like path.join, so messages stay tidy.
pub fn clean(p: PathBuf) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::ParentDir if out.file_name().is_some() => {
                out.pop();
            }
            c => out.push(c),
        }
    }
    out
}

pub fn daemon_script() -> PathBuf {
    clean(locate_daemon())
}

/// Where the one-file installer puts surf (src/package.rs). Not the data: profiles stay in base_dir().
pub fn install_root() -> PathBuf {
    if let Some(d) = env_nonempty("SURF_APP_ROOT") {
        return PathBuf::from(d);
    }
    if cfg!(windows) {
        if let Some(local) = env_nonempty("LOCALAPPDATA") {
            return PathBuf::from(local).join("Programs").join("Surf");
        }
    }
    let home = env_nonempty(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).unwrap_or_else(|| ".".into());
    PathBuf::from(home).join(".local").join("share").join("surf-app")
}

/// The installed app this exe belongs to: <root>/app/<version>, with root one folder up, or named in surf.app
/// next to a copy that lives elsewhere on PATH. None in a checkout.
pub fn installed_app() -> Option<&'static PathBuf> {
    static APP: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    APP.get_or_init(|| {
        let exe = env::current_exe().ok()?;
        let root = match fs::read_to_string(exe.with_extension("app")) {
            Ok(r) => PathBuf::from(r.trim()),
            Err(_) => exe.parent()?.parent()?.to_path_buf(),
        };
        let version = fs::read_to_string(root.join("current")).ok()?;
        let app = root.join("app").join(version.trim());
        app.join("src").join("daemon.js").exists().then_some(app)
    })
    .as_ref()
}

pub fn installed_version() -> Option<&'static str> {
    installed_app()?.file_name()?.to_str()
}

pub fn installed_node(app: &Path) -> PathBuf {
    app.join(if cfg!(windows) { "node.exe" } else { "node" })
}

fn locate_daemon() -> PathBuf {
    // First, so a SURF_DAEMON left by an older install cannot send this one back to a git checkout.
    if let Some(app) = installed_app() {
        return app.join("src").join("daemon.js");
    }
    if let Some(p) = env::var_os("SURF_DAEMON").filter(|p| !p.is_empty()) {
        return p.into();
    }
    if let Ok(exe) = env::current_exe() {
        let near = exe.parent().map(|d| d.join("..").join("src").join("daemon.js"));
        if let Some(p) = near.filter(|p| p.exists()) {
            return p;
        }
    }
    Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("src").join("daemon.js")
}

/// help.txt next to daemon.js, else the copy built in, else one generated from the spec.
pub fn help_text() -> Vec<u8> {
    let on_disk = daemon_script().parent().map(|d| d.join("help.txt")).and_then(|p| fs::read(p).ok());
    on_disk.unwrap_or_else(|| if gen::HELP_TXT.is_empty() { gen::GENERATED_HELP } else { gen::HELP_TXT }.as_bytes().to_vec())
}

pub fn node() -> std::ffi::OsString {
    env::var_os("SURF_NODE").filter(|n| !n.is_empty()).unwrap_or_else(|| installed_app().map_or_else(|| "node".into(), |a| installed_node(a).into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dot_surf_parsing() {
        assert_eq!(parse_dot_surf("profile=work\n").as_deref(), Some("work"));
        assert_eq!(parse_dot_surf("# team default\n\n  profile = client-a  # comment\n").as_deref(), Some("client-a"));
        assert_eq!(parse_dot_surf("profile=\"q\"").as_deref(), Some("q"));
        assert_eq!(parse_dot_surf("#profile=no\nother=x\n"), None);
        assert_eq!(parse_dot_surf("profile=\n"), None);
        assert_eq!(parse_dot_surf("\u{feff}profile=bom\r\n").as_deref(), Some("bom"));
    }

    #[test]
    fn dot_surf_walks_up() {
        let root = env::temp_dir().join(format!("surf-dotsurf-{}", std::process::id()));
        let deep = root.join("a").join("b").join("c");
        fs::create_dir_all(&deep).unwrap();
        fs::write(root.join("a").join(".surf"), "# project\nprofile=proj\n").unwrap();
        fs::create_dir_all(root.join("a").join("b").join(".surf")).unwrap(); // a dir named .surf is ignored
        let (name, dir) = project_profile(&deep).unwrap();
        assert_eq!((name.as_str(), dir), ("proj", root.join("a")));
        fs::write(deep.join(".surf"), "profile=inner").unwrap();
        assert_eq!(project_profile(&deep).unwrap().0, "inner", "nearest wins");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn names() {
        assert!(valid_name("work") && valid_name("a.b_c-9") && !valid_name("-x") && !valid_name("") && !valid_name(&"a".repeat(41)));
        assert!(profile_name(Some(&Value::Bool(true))).is_err());
        assert_eq!(profile_name(Some(&Value::String("flagged".into()))).unwrap(), "flagged");
        assert!(profile_name(Some(&Value::String("../x".into()))).is_err());
    }
}
