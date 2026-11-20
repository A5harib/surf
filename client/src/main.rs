//! Native client for the surf daemon. Behaves like bin/surf.js, minus the
//! ~50-80ms Node boot that every agent call would otherwise pay.

use serde_json::{json, Map, Value};
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread::sleep;
use std::time::{Duration, Instant};

type Res<T> = Result<T, String>;
type Flags = Map<String, Value>;

// Must stay in sync with VALUE_FLAGS in src/client.js (which bin/surf.js uses).
const VALUE_FLAGS: &[&str] = &[
    "profile", "session", "out", "timeout", "wait", "frame", "button", "max", "delay", "type", "quality", "url", "text", "el",
    "gone", "load", "filter", "scale", "max-height", "agent", "accuracy", "origin",
    "status", "body", "body-file", "header", "headers", "method", "data", "domain", "path", "expires", "samesite",
];

// Used when help.txt is not next to daemon.js (e.g. the exe was copied elsewhere).
const EMBEDDED_HELP: &str = include_str!("../../src/help.txt");

// ---------- arguments ----------

/// Same rules as `parse()` in bin/surf.js: `--k=v`, value flags, bare booleans, `--` terminator.
fn parse(argv: &[String]) -> (Vec<String>, Flags) {
    let mut args = Vec::new();
    let mut flags = Flags::new();
    let mut i = 0;
    while i < argv.len() {
        let a = &argv[i];
        if a == "--" {
            args.extend(argv[i + 1..].iter().cloned());
            break;
        }
        if a.starts_with("--") && a.len() > 2 {
            if let Some(eq) = a.find('=') {
                flags.insert(a[2..eq].to_string(), Value::String(a[eq + 1..].to_string()));
            } else if VALUE_FLAGS.contains(&&a[2..]) && i + 1 < argv.len() && !argv[i + 1].starts_with("--") {
                i += 1;
                flags.insert(a[2..].to_string(), Value::String(argv[i].clone()));
            } else {
                flags.insert(a[2..].to_string(), Value::Bool(true));
            }
        } else {
            args.push(a.clone());
        }
        i += 1;
    }
    (args, flags)
}

/// JS truthiness for the only values a flag can hold: `true` or a string.
fn truthy(v: Option<&Value>) -> bool {
    match v {
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) => !s.is_empty(),
        _ => false,
    }
}

// JS `\s` and `String.prototype.trim` treat U+FEFF as space and U+0085 as not; Rust is the reverse.
fn is_ws(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
        | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

fn is_line_term(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// Splits on newlines and `;;`, like `text.split(/\n|;;/)`.
fn split_lines(text: &str) -> Vec<&str> {
    let b = text.as_bytes();
    let (mut parts, mut start, mut i) = (Vec::new(), 0, 0);
    while i < b.len() {
        if b[i] == b'\n' {
            parts.push(&text[start..i]);
            i += 1;
            start = i;
        } else if b[i] == b';' && b.get(i + 1) == Some(&b';') {
            parts.push(&text[start..i]);
            i += 2;
            start = i;
        } else {
            i += 1;
        }
    }
    parts.push(&text[start..]);
    parts
}

/// Emulates `l.match(/"(?:[^"\\]|\\.)*"|'[^']*'|\S+/g)`.
fn tokens(line: &str) -> Vec<String> {
    let c: Vec<char> = line.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < c.len() {
        if is_ws(c[i]) {
            i += 1;
            continue;
        }
        let end = double_quoted(&c, i).or_else(|| single_quoted(&c, i)).unwrap_or_else(|| {
            let mut j = i;
            while j < c.len() && !is_ws(c[j]) {
                j += 1;
            }
            j
        });
        out.push(c[i..end].iter().collect());
        i = end;
    }
    out
}

fn double_quoted(c: &[char], i: usize) -> Option<usize> {
    if c[i] != '"' {
        return None;
    }
    let mut j = i + 1;
    while j < c.len() {
        match c[j] {
            '"' => return Some(j + 1),
            '\\' if j + 1 < c.len() && !is_line_term(c[j + 1]) => j += 2,
            '\\' => return None,
            _ => j += 1,
        }
    }
    None
}

fn single_quoted(c: &[char], i: usize) -> Option<usize> {
    if c[i] != '\'' {
        return None;
    }
    c[i + 1..].iter().position(|&x| x == '\'').map(|p| i + 1 + p + 1)
}

/// `"..."` is JSON-unescaped, `'...'` is literal, matching `/^".*"$/` (no line breaks inside).
fn unquote(w: &str) -> Res<String> {
    let c: Vec<char> = w.chars().collect();
    let quoted_by = |q: char| c.len() >= 2 && c[0] == q && c[c.len() - 1] == q && !c[1..c.len() - 1].iter().any(|&x| is_line_term(x));
    if quoted_by('"') {
        serde_json::from_str::<String>(w).map_err(|e| e.to_string())
    } else if quoted_by('\'') {
        Ok(c[1..c.len() - 1].iter().collect())
    } else {
        Ok(w.to_string())
    }
}

fn split_batch(text: &str) -> Res<Vec<Value>> {
    let mut cmds = Vec::new();
    for l in split_lines(text) {
        let l = l.trim_matches(is_ws);
        if l.is_empty() || l.starts_with('#') {
            continue;
        }
        let words = tokens(l).iter().map(|w| unquote(w)).collect::<Res<Vec<_>>>()?;
        let (args, flags) = parse(&words[1..]);
        cmds.push(json!({ "cmd": words[0], "args": args, "flags": flags }));
    }
    Ok(cmds)
}

// ---------- paths ----------

fn base_dir() -> PathBuf {
    match env::var("SURF_HOME") {
        Ok(h) if !h.is_empty() => PathBuf::from(h),
        _ => repo_home(),
    }
}

/// Same as `REPO_HOME` in src/paths.js: `<repo>/home`, next to the daemon's src/.
/// Canonicalize first: the install puts a junction `~/.local/src` -> `<repo>/src`.
fn repo_home() -> PathBuf {
    let script = locate_daemon();
    let real = fs::canonicalize(&script).unwrap_or(script);
    let real = match real.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
        Some(s) => PathBuf::from(s),
        None => real,
    };
    clean(real.join("..").join("..").join("home"))
}

fn env_nonempty(name: &str) -> Option<String> {
    env::var(name).ok().filter(|v| !v.is_empty())
}

/// Same as `NAME_RE` in src/client.js: /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.
fn valid_name(n: &str) -> bool {
    let mut chars = n.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && n.len() <= 40
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// Same as `agentName` in src/client.js: --agent, then SURF_AGENT, else no id (the shared current tab).
fn agent_name(flag: Option<&Value>) -> Res<String> {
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

/// Same order as `profileName` in src/client.js: flag, SURF_PROFILE, SURF_SESSION, `<base>/current`, "default".
fn profile_name(flag: Option<&Value>) -> Res<String> {
    let from_flag = match flag {
        Some(Value::Bool(true)) => return Err("--profile needs a name, e.g. --profile work".into()),
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => None,
    };
    let current = || {
        let text = fs::read(base_dir().join("current")).ok()?;
        Some(String::from_utf8_lossy(&text).trim_matches(is_ws).to_string()).filter(|t| !t.is_empty())
    };
    let name = from_flag
        .or_else(|| env_nonempty("SURF_PROFILE"))
        .or_else(|| env_nonempty("SURF_SESSION"))
        .or_else(current)
        .unwrap_or_else(|| "default".into());
    if valid_name(&name) {
        Ok(name)
    } else {
        Err(format!("bad profile name \"{name}\". Use letters, digits, dot, dash or underscore (max 40)."))
    }
}

/// "default" is the base dir itself, anything else is `<base>/profiles/<name>`.
fn profile_home(name: &str) -> PathBuf {
    let base = base_dir();
    if name == "default" {
        return base;
    }
    let joined = base.join("profiles").join(name);
    // path.join normalizes separators on Windows; mirror it so printed paths match.
    if cfg!(windows) { clean(PathBuf::from(joined.to_string_lossy().replace('/', "\\"))) } else { clean(joined) }
}

/// Resolves `..` lexically, like path.join, so messages stay tidy.
fn clean(p: PathBuf) -> PathBuf {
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

fn daemon_script() -> PathBuf {
    clean(locate_daemon())
}

fn locate_daemon() -> PathBuf {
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

fn help_text() -> Vec<u8> {
    let on_disk = daemon_script().parent().map(|d| d.join("help.txt")).and_then(|p| fs::read(p).ok());
    on_disk.unwrap_or_else(|| EMBEDDED_HELP.as_bytes().to_vec())
}

// ---------- http ----------

struct Endpoint {
    port: u16,
    token: String,
}

fn read_state(path: &Path) -> Option<Value> {
    let v: Value = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    (!matches!(v, Value::Null | Value::Bool(false))).then_some(v)
}

fn endpoint(state: &Value) -> Option<Endpoint> {
    Some(Endpoint { port: state["port"].as_u64()?.try_into().ok()?, token: state["token"].as_str()?.to_string() })
}

fn connect(ep: &Endpoint) -> io::Result<TcpStream> {
    let s = TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], ep.port)), Duration::from_secs(2))?;
    s.set_nodelay(true)?;
    Ok(s)
}

/// One request per connection, `Connection: close`, read until EOF.
fn exchange(mut s: TcpStream, ep: &Endpoint, method: &str, path: &str, body: Option<&str>) -> io::Result<(u16, Vec<u8>)> {
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nx-surf-token: {}\r\nConnection: close\r\n", ep.port, ep.token);
    if let Some(b) = body {
        req += &format!("content-type: application/json\r\ncontent-length: {}\r\n", b.len());
    }
    req += "\r\n";
    req += body.unwrap_or("");
    s.write_all(req.as_bytes())?; // one write: headers and body leave together
    let mut buf = Vec::new();
    if let Err(e) = s.read_to_end(&mut buf) {
        if buf.is_empty() {
            return Err(e); // a reset after data arrived is just the daemon hanging up
        }
    }
    Ok(parse_response(&buf))
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

fn parse_response(buf: &[u8]) -> (u16, Vec<u8>) {
    let split = find(buf, b"\r\n\r\n");
    let (head, body) = match split {
        Some(i) => (&buf[..i], &buf[i + 4..]),
        None => (buf, &buf[buf.len()..]),
    };
    let head = String::from_utf8_lossy(head).to_lowercase();
    let mut lines = head.lines();
    let status = lines.next().and_then(|l| l.split_whitespace().nth(1)).and_then(|s| s.parse().ok()).unwrap_or(0);
    let header = |name: &str| lines.clone().find_map(|l| l.strip_prefix(name)?.strip_prefix(':').map(|v| v.trim().to_string()));
    if header("transfer-encoding").is_some_and(|v| v.contains("chunked")) {
        return (status, dechunk(body));
    }
    let len = header("content-length").and_then(|v| v.parse::<usize>().ok());
    (status, body[..len.map_or(body.len(), |n| n.min(body.len()))].to_vec())
}

fn dechunk(mut body: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    while let Some(eol) = find(body, b"\r\n") {
        let size_text = String::from_utf8_lossy(&body[..eol]);
        let Ok(size) = usize::from_str_radix(size_text.split(';').next().unwrap_or("").trim(), 16) else { break };
        body = &body[eol + 2..];
        if size == 0 {
            break;
        }
        let n = size.min(body.len());
        out.extend_from_slice(&body[..n]);
        body = &body[n..];
        body = body.strip_prefix(b"\r\n").unwrap_or(body);
    }
    out
}

fn healthy(ep: &Endpoint) -> bool {
    let Ok(s) = connect(ep) else { return false };
    let _ = s.set_read_timeout(Some(Duration::from_secs(5)));
    matches!(exchange(s, ep, "GET", "/health", None), Ok((200, _)))
}

// ---------- daemon lifecycle ----------

fn spawn_daemon(home: &Path, log: &Path, lazy: bool) -> Res<()> {
    let script = daemon_script();
    if !script.exists() {
        return Err(format!("daemon script not found at {}", script.display()));
    }
    let log_file = OpenOptions::new().create(true).append(true).open(log).map_err(|e| e.to_string())?;
    let log_err = log_file.try_clone().map_err(|e| e.to_string())?;
    let node = env::var_os("SURF_NODE").filter(|n| !n.is_empty()).unwrap_or_else(|| "node".into());
    let mut cmd = Command::new(node);
    cmd.arg(script)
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

fn ensure_daemon(home: &Path, state: &Path, lazy: bool) -> Res<Endpoint> {
    if let Some(ep) = read_state(state).as_ref().and_then(endpoint).filter(healthy) {
        return Ok(ep);
    }
    fs::create_dir_all(home).map_err(|e| e.to_string())?;
    let log = home.join("daemon.log");
    spawn_daemon(home, &log, lazy)?;
    let deadline = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline {
        sleep(Duration::from_millis(25));
        if let Some(ep) = read_state(state).as_ref().and_then(endpoint).filter(healthy) {
            return Ok(ep);
        }
    }
    Err(format!("daemon did not start within 15s, see {}", log.display()))
}

/// Posts the commands. Skips the separate health probe: a refused connection or a 403
/// means nothing ran, so only then do we pay for the slow start-up path.
fn send(home: &Path, state: &Path, cmds: &[Value], agent: &str) -> Res<Value> {
    let body = if agent.is_empty() { json!({ "cmds": cmds }) } else { json!({ "cmds": cmds, "agent": agent }) }.to_string();
    let post = |ep: &Endpoint, s: TcpStream| exchange(s, ep, "POST", "/run", Some(&body)).map_err(|_| "fetch failed".to_string());
    let mut reply = None;
    if let Some(ep) = read_state(state).as_ref().and_then(endpoint) {
        if let Ok(s) = connect(&ep) {
            reply = Some(post(&ep, s)?).filter(|(status, _)| *status != 403);
        }
    }
    let (status, bytes) = match reply {
        Some(r) => r,
        None => {
            let ep = ensure_daemon(home, state, cmds.first().is_some_and(|c| c["cmd"] == "show"))?;
            let s = connect(&ep).map_err(|_| "fetch failed".to_string())?;
            post(&ep, s)?
        }
    };
    if status != 200 {
        return Err(format!("daemon refused the request (HTTP {status})"));
    }
    let malformed = || "daemon sent a malformed reply, see daemon.log".to_string();
    let reply: Value = serde_json::from_slice(&bytes).map_err(|_| malformed())?;
    reply["results"].is_array().then_some(reply).ok_or_else(malformed)
}

// ---------- output ----------

fn write_out(bytes: &[u8]) {
    let mut o = io::stdout().lock();
    let _ = o.write_all(bytes).and_then(|_| o.flush());
}

fn write_err(text: &str) {
    let _ = io::stderr().lock().write_all(text.as_bytes());
}

/// `[cmd]` or `[cmd arg0]`, with arg0 cut to 39 UTF-16 units plus an ellipsis past 40 (as in bin/surf.js).
fn label(cmd: &Value) -> String {
    let name = cmd["cmd"].as_str().unwrap_or("");
    let Some(arg) = cmd["args"][0].as_str() else { return format!("[{name}]") };
    let units: Vec<u16> = arg.encode_utf16().collect();
    let arg = if units.len() > 40 { format!("{}\u{2026}", String::from_utf16_lossy(&units[..39])) } else { arg.to_string() };
    format!("[{name} {arg}]")
}

/// Returns true when every command succeeded. With several commands (batch) each line is labelled.
fn print(results: &[Value], json_mode: bool, cmds: &[Value]) -> bool {
    let all_ok = results.iter().all(|r| r["ok"] == Value::Bool(true));
    if json_mode {
        let text = if results.len() == 1 { results[0].to_string() } else { Value::Array(results.to_vec()).to_string() };
        write_out(format!("{text}\n").as_bytes());
        return all_ok;
    }
    let many = cmds.len() > 1;
    for (i, r) in results.iter().enumerate() {
        let tag = if many { cmds.get(i).map(label).unwrap_or_default() } else { String::new() };
        if let Some(Value::String(n)) = r.get("notice").filter(|n| n.as_str() != Some("")) {
            write_err(&format!("note: {n}\n"));
        }
        if r["ok"] == Value::Bool(true) {
            let out = match r.get("out") {
                Some(Value::String(s)) => s.clone(),
                None => String::new(),
                Some(v) => serde_json::to_string_pretty(v).unwrap_or_default(),
            };
            if many {
                let sep = if out.contains('\n') { "\n" } else { " " };
                let line = if out.is_empty() { format!("{tag}\n") } else { format!("{tag}{sep}{out}\n") };
                write_out(line.as_bytes());
            } else if !out.is_empty() {
                write_out(format!("{out}\n").as_bytes());
            }
        } else {
            let msg = match r.get("error") {
                Some(Value::String(s)) => s.clone(),
                Some(v) => v.to_string(),
                None => "undefined".into(),
            };
            let tag = if many { format!("{tag} ") } else { String::new() };
            write_err(&format!("error: {tag}{msg}\n"));
            // A lone word that is not a command may be a profile name the person has not created yet.
            if let [only] = cmds {
                let word = only["cmd"].as_str().unwrap_or("");
                if msg.starts_with("unknown command \"") && valid_name(word) && only["args"].as_array().is_some_and(|a| a.is_empty()) {
                    write_err(&format!("to open a profile with that name, create it first: surf profile new {word}\n"));
                }
            }
        }
    }
    all_ok
}

// ---------- local commands ----------

/// `mcp`, `setup`, `do`, `profile` and `profiles` skip the daemon: they run a sibling script with
/// the raw argv after the command word, same as the LOCAL table in bin/surf.js.
/// SURF_HOME stays the base dir (profiles live under it); an explicit profile goes down by name.
fn run_local(cmd: &str, argv: &[String], picked: Option<&str>) -> Option<Res<i32>> {
    let (script, lead): (&str, &[&str]) = match cmd {
        "mcp" => ("mcp.js", &[]),
        "profile" | "profiles" => ("profiles.js", &[]),
        "setup" | "do" => ("agents.js", &[cmd]),
        _ => return None,
    };
    let path = daemon_script().with_file_name(script);
    if !path.exists() {
        return Some(Err(format!("{} not found", path.display())));
    }
    let after = argv.iter().position(|a| a == cmd).map_or(0, |i| i + 1);
    let node = env::var_os("SURF_NODE").filter(|n| !n.is_empty()).unwrap_or_else(|| "node".into());
    let mut child = Command::new(node);
    child.arg(&path).args(lead).args(&argv[after..]);
    if let Some(name) = picked {
        child.env("SURF_PROFILE", name).env("SURF_SESSION", "");
    }
    Some(child.status().map(|s| s.code().unwrap_or(1)).map_err(|e| format!("could not start node: {e}")))
}

// ---------- main ----------

fn run() -> Res<i32> {
    let argv: Vec<String> = env::args_os().skip(1).map(|a| a.to_string_lossy().into_owned()).collect();
    let (mut args, mut flags) = parse(&argv);
    let mut cmd = if args.is_empty() { String::new() } else { args.remove(0) };
    if cmd == "help" || truthy(flags.get("help")) {
        write_out(&help_text());
        return Ok(0);
    }
    // Bare `surf` opens the browser for the person; `surf <profile>` opens that profile.
    let is_local = matches!(cmd.as_str(), "mcp" | "setup" | "do" | "profile" | "profiles");
    if cmd.is_empty() {
        cmd = "show".into();
    } else if args.is_empty() && !flags.contains_key("profile") && !flags.contains_key("session")
        && !is_local && valid_name(&cmd) && profile_home(&cmd).exists()
    {
        flags.insert("profile".into(), Value::String(cmd.clone()));
        cmd = "show".into();
    }
    let pick = flags.get("profile").or(flags.get("session"));
    let name = profile_name(pick)?;
    let home = profile_home(&name);
    let explicit = truthy(pick).then_some(name.as_str());
    flags.shift_remove("profile");
    flags.shift_remove("session");
    if let Some(code) = run_local(&cmd, &argv, explicit) {
        return code;
    }
    // `surf do --agent codex` (local) means something else; only daemon commands take an agent id.
    let agent = agent_name(flags.get("agent"))?;
    flags.shift_remove("agent");
    let state = home.join("daemon.json");
    if (cmd == "stop" || cmd == "done")
        && !read_state(&state).as_ref().and_then(endpoint).is_some_and(|ep| healthy(&ep))
    {
        if truthy(flags.get("json")) {
            write_out(format!("{}\n", json!({ "ok": true, "out": "not running", "ms": 0 })).as_bytes());
        } else {
            write_out(b"not running\n");
        }
        return Ok(0);
    }

    // status must not boot a browser just to report that none is running.
    if cmd == "status" && !read_state(&state).as_ref().and_then(endpoint).is_some_and(|ep| healthy(&ep)) {
        let out = format!("browser: not running\nprofile: {name}\nhome: {}", home.display());
        if truthy(flags.get("json")) {
            write_out(format!("{}\n", json!({ "ok": true, "out": out, "ms": 0 })).as_bytes());
        } else {
            write_out(format!("{out}\n").as_bytes());
        }
        return Ok(0);
    }

    let cmds = if cmd == "batch" {
        let text = if args.is_empty() {
            let mut raw = Vec::new();
            let _ = io::stdin().read_to_end(&mut raw);
            String::from_utf8_lossy(&raw).into_owned()
        } else {
            args.join(" ")
        };
        let mut cmds = split_batch(&text)?;
        if truthy(flags.get("continue")) {
            for c in &mut cmds {
                c["flags"]["continue"] = Value::Bool(true);
            }
        }
        cmds
    } else {
        vec![json!({ "cmd": cmd, "args": args, "flags": flags })]
    };

    let reply = send(&home, &state, &cmds, &agent)?;
    let Some(results) = reply["results"].as_array() else {
        return Err("daemon sent a malformed reply, see daemon.log".into());
    };
    Ok(if print(results, truthy(flags.get("json")), &cmds) { 0 } else { 1 })
}

fn main() {
    let code = run().unwrap_or_else(|e| {
        write_err(&format!("error: {e}\n"));
        1
    });
    std::process::exit(code);
}
