//! Talking to a daemon: daemon.json, PID liveness, named pipe / Unix socket / TCP, one HTTP/1.1
//! request per connection. Same contract as src/ipc.js and src/client.js.

use serde_json::Value;
use std::fs;
use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::Path;
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

/// daemon.json: `{ port, pipe, token, pid, started, version, spec_hash }`. Needs a token and a way in.
#[derive(Clone, Debug, Default)]
pub struct State {
    pub port: Option<u16>,
    pub pipe: Option<String>,
    pub token: String,
    pub pid: Option<u32>,
    pub version: Option<String>,
    pub spec_hash: Option<String>,
}

pub fn parse_state(bytes: &[u8]) -> Option<State> {
    let v: Value = serde_json::from_slice(bytes).ok()?;
    let s = |k: &str| v[k].as_str().filter(|s| !s.is_empty()).map(String::from);
    let st = State {
        port: v["port"].as_u64().and_then(|p| u16::try_from(p).ok()).filter(|p| *p != 0),
        pipe: s("pipe"),
        token: v["token"].as_str()?.to_string(),
        pid: v["pid"].as_u64().and_then(|p| u32::try_from(p).ok()).filter(|p| *p != 0),
        version: s("version"),
        spec_hash: s("spec_hash"),
    };
    (st.port.is_some() || st.pipe.is_some()).then_some(st)
}

pub fn read_state(path: &Path) -> Option<State> {
    parse_state(&fs::read(path).ok()?)
}

/// Where a daemon for `home` listens when daemon.json does not say.
/// Windows: `\\.\pipe\surf-<sha256(path.resolve(home).toLowerCase())[..16]>`, Unix: `<home>/daemon.sock`.
/// Same as `pipePathFor` in src/ipc.js.
pub fn default_pipe(home: &Path) -> String {
    let abs = if home.is_absolute() { home.to_path_buf() } else { std::env::current_dir().unwrap_or_default().join(home) };
    let abs = crate::paths::clean(abs);
    if cfg!(windows) {
        // path.resolve: backslashes, `..` resolved, no trailing separator except on a drive root.
        let mut key = abs.to_string_lossy().replace('/', "\\");
        while key.ends_with('\\') && !key.ends_with(":\\") {
            key.pop();
        }
        format!(r"\\.\pipe\surf-{}", &crate::sha256::hex(key.to_lowercase().as_bytes())[..16])
    } else {
        abs.join("daemon.sock").to_string_lossy().into_owned()
    }
}

// ---------- pid ----------

#[cfg(windows)]
pub fn pid_alive(pid: u32) -> bool {
    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> isize;
        fn GetExitCodeProcess(handle: isize, code: *mut u32) -> i32;
        fn CloseHandle(handle: isize) -> i32;
        fn GetLastError() -> u32;
    }
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const STILL_ACTIVE: u32 = 259;
    const ERROR_ACCESS_DENIED: u32 = 5;
    if pid == 0 {
        return false;
    }
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h == 0 {
            return GetLastError() == ERROR_ACCESS_DENIED; // exists, just not ours to open
        }
        let mut code = 0u32;
        let ok = GetExitCodeProcess(h, &mut code);
        CloseHandle(h);
        ok == 0 || code == STILL_ACTIVE
    }
}

#[cfg(unix)]
pub fn pid_alive(pid: u32) -> bool {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    let Ok(p) = i32::try_from(pid) else { return false };
    if p <= 0 {
        return false;
    }
    unsafe { kill(p, 0) == 0 } || io::Error::last_os_error().raw_os_error() == Some(1) // EPERM: alive, not ours
}

/// False only when daemon.json names a pid that is gone. That is the stale-file case that used
/// to cost a 2 s TCP connect timeout on Windows; now it costs one syscall.
pub fn maybe_alive(st: &State) -> bool {
    st.pid.is_none_or(pid_alive)
}

// ---------- connections ----------

pub enum Conn {
    Tcp(TcpStream),
    #[cfg(windows)]
    Pipe(fs::File),
    #[cfg(unix)]
    Unix(std::os::unix::net::UnixStream),
}

impl Read for Conn {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            Conn::Tcp(s) => s.read(buf),
            #[cfg(windows)]
            Conn::Pipe(s) => s.read(buf),
            #[cfg(unix)]
            Conn::Unix(s) => s.read(buf),
        }
    }
}

impl Write for Conn {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match self {
            Conn::Tcp(s) => s.write(buf),
            #[cfg(windows)]
            Conn::Pipe(s) => s.write(buf),
            #[cfg(unix)]
            Conn::Unix(s) => s.write(buf),
        }
    }
    fn flush(&mut self) -> io::Result<()> {
        match self {
            Conn::Tcp(s) => s.flush(),
            #[cfg(windows)]
            Conn::Pipe(s) => s.flush(),
            #[cfg(unix)]
            Conn::Unix(s) => s.flush(),
        }
    }
}

#[cfg(windows)]
fn open_pipe(path: &str) -> io::Result<Conn> {
    const ERROR_PIPE_BUSY: i32 = 231;
    let until = std::time::Instant::now() + Duration::from_secs(1);
    loop {
        match fs::OpenOptions::new().read(true).write(true).open(path) {
            Ok(f) => return Ok(Conn::Pipe(f)),
            // Every server instance is mid-handshake; one frees up within microseconds.
            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) && std::time::Instant::now() < until => {
                thread::sleep(Duration::from_millis(2))
            }
            Err(e) => return Err(e),
        }
    }
}

#[cfg(unix)]
fn open_pipe(path: &str) -> io::Result<Conn> {
    std::os::unix::net::UnixStream::connect(path).map(Conn::Unix)
}

fn gone() -> io::Error {
    io::Error::new(io::ErrorKind::NotFound, "daemon is not running")
}

/// Pipe first when daemon.json has one (a missing pipe fails in microseconds), then TCP.
pub fn connect(st: &State) -> io::Result<Conn> {
    if !maybe_alive(st) {
        return Err(gone());
    }
    let mut err = None;
    if let Some(p) = &st.pipe {
        match open_pipe(p) {
            Ok(c) => return Ok(c),
            Err(e) => err = Some(e),
        }
    }
    if let Some(port) = st.port {
        let s = TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_secs(2))?;
        s.set_nodelay(true)?;
        return Ok(Conn::Tcp(s));
    }
    Err(err.unwrap_or_else(gone))
}

pub fn request_bytes(st: &State, method: &str, path: &str, body: Option<&str>) -> String {
    // The daemon checks Host against 127.0.0.1/localhost; over a pipe there is no port to name.
    let host = st.port.map_or_else(|| "localhost".to_string(), |p| format!("127.0.0.1:{p}"));
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: {host}\r\nx-surf-token: {}\r\nConnection: close\r\n", st.token);
    if let Ok(cap) = std::env::var("SURF_CAP_TOKEN") {
        if !cap.is_empty() && !cap.contains('\r') && !cap.contains('\n') {
            req += &format!("x-surf-cap-token: {cap}\r\n");
        }
    }
    if let Some(b) = body {
        req += &format!("content-type: application/json\r\ncontent-length: {}\r\n", b.len());
    }
    req += "\r\n";
    req += body.unwrap_or("");
    req
}

/// One request, `Connection: close`, read until EOF or `deadline`. The read runs on its own thread
/// because a Windows pipe handle has no read timeout; on a deadline the thread is simply left behind.
pub fn exchange(mut conn: Conn, st: &State, method: &str, path: &str, body: Option<&str>, deadline: Duration) -> io::Result<(u16, Vec<u8>)> {
    conn.write_all(request_bytes(st, method, path, body).as_bytes())?; // one write: headers and body leave together
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut buf = Vec::new();
        let r = conn.read_to_end(&mut buf);
        let _ = tx.send((r, buf));
    });
    let (r, buf) = rx.recv_timeout(deadline).map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "no reply"))?;
    if let Err(e) = r {
        if buf.is_empty() {
            return Err(e); // a reset after data arrived is just the daemon hanging up
        }
    }
    Ok(parse_response(&buf))
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

pub fn parse_response(buf: &[u8]) -> (u16, Vec<u8>) {
    let (head, body) = match find(buf, b"\r\n\r\n") {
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

// ---------- health ----------

/// `/health` answers `{ ok, version, spec_hash, idle }`; older daemons answer plain `ok`.
#[derive(Debug, Default, PartialEq)]
pub struct Health {
    pub version: Option<String>,
    pub spec_hash: Option<String>,
    pub idle: Option<bool>,
}

pub fn parse_health(body: &[u8]) -> Option<Health> {
    let v: Value = match serde_json::from_slice(body) {
        Ok(v @ Value::Object(_)) => v,
        _ => return Some(Health::default()), // legacy "ok"
    };
    if v["ok"] == Value::Bool(false) {
        return None;
    }
    let s = |k: &str| v[k].as_str().map(String::from);
    Some(Health { version: s("version"), spec_hash: s("spec_hash"), idle: v["idle"].as_bool() })
}

pub fn health(st: &State) -> Option<Health> {
    let c = connect(st).ok()?;
    match exchange(c, st, "GET", "/health", None, Duration::from_secs(5)) {
        Ok((200, body)) => parse_health(&body),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn state_fields() {
        let st = parse_state(br#"{"port":5123,"token":"t","pid":42,"started":1,"version":"0.2.0","spec_hash":"abc"}"#).unwrap();
        assert_eq!((st.port, st.pid, st.token.as_str()), (Some(5123), Some(42), "t"));
        assert_eq!(st.spec_hash.as_deref(), Some("abc"));
        assert!(st.pipe.is_none());
        let st = parse_state(br#"{"pipe":"\\\\.\\pipe\\surf-x","token":"t"}"#).unwrap();
        assert_eq!(st.pipe.as_deref(), Some(r"\\.\pipe\surf-x"));
        assert!(parse_state(br#"{"token":"t"}"#).is_none(), "no way in");
        assert!(parse_state(br#"{"port":1}"#).is_none(), "no token");
        assert!(parse_state(b"null").is_none());
    }

    #[test]
    fn health_formats() {
        assert_eq!(parse_health(b"ok"), Some(Health::default()));
        let h = parse_health(br#"{"ok":true,"version":"0.2.0","spec_hash":"abc123","idle":true}"#).unwrap();
        assert_eq!((h.spec_hash.as_deref(), h.idle), (Some("abc123"), Some(true)));
        assert_eq!(parse_health(br#"{"ok":false}"#), None);
    }

    #[test]
    fn pid_check() {
        assert!(pid_alive(std::process::id()));
        assert!(!pid_alive(0));
        // Spawn and reap a short-lived process: its pid is dead afterwards.
        let mut child = if cfg!(windows) {
            std::process::Command::new("cmd").args(["/C", "exit"]).spawn().unwrap()
        } else {
            std::process::Command::new("true").spawn().unwrap()
        };
        let pid = child.id();
        child.wait().unwrap();
        drop(child);
        assert!(!pid_alive(pid));
        let st = State { pid: Some(pid), port: Some(1), token: "t".into(), ..Default::default() };
        let t = std::time::Instant::now();
        assert!(connect(&st).is_err());
        assert!(t.elapsed() < Duration::from_millis(50), "dead pid must fail fast");
    }

    #[test]
    fn pipe_name() {
        let p = default_pipe(Path::new("C:/Users/X/surf/home"));
        if cfg!(windows) {
            assert!(p.starts_with(r"\\.\pipe\surf-") && p.len() == r"\\.\pipe\surf-".len() + 16);
            assert_eq!(p, default_pipe(Path::new(r"c:\users\x\SURF\home")), "case and slashes do not matter");
            assert_eq!(p, default_pipe(Path::new(r"C:\Users\X\surf\home\")), "trailing separator");
            assert_eq!(p, default_pipe(Path::new(r"C:\Users\X\surf\tmp\..\home")), "dot-dot");
            // node -e "require('crypto').createHash('sha256').update(require('path').resolve('C:/Users/X/surf/home').toLowerCase()).digest('hex').slice(0,16)"
            assert_eq!(p, format!(r"\\.\pipe\surf-{}", &crate::sha256::hex(br"c:\users\x\surf\home")[..16]));
        } else {
            assert!(p.ends_with("daemon.sock"));
        }
    }

    #[test]
    fn missing_pipe_fails_fast() {
        let name = if cfg!(windows) { r"\\.\pipe\surf-test-does-not-exist".to_string() } else { "/tmp/surf-test-none.sock".into() };
        let st = State { pipe: Some(name), token: "t".into(), ..Default::default() };
        let t = std::time::Instant::now();
        assert!(connect(&st).is_err());
        assert!(t.elapsed() < Duration::from_millis(50));
    }

    #[test]
    fn http_over_tcp_with_deadline() {
        use std::net::TcpListener;
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            // first connection answers, second never does
            let (mut s, _) = l.accept().unwrap();
            let mut buf = [0u8; 4096];
            let n = s.read(&mut buf).unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            s.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok").unwrap();
            drop(s);
            let (s2, _) = l.accept().unwrap();
            thread::sleep(Duration::from_millis(500));
            drop(s2);
            req
        });
        let st = State { port: Some(port), token: "tok".into(), ..Default::default() };
        let (status, body) = exchange(connect(&st).unwrap(), &st, "POST", "/run", Some("{}"), Duration::from_secs(5)).unwrap();
        assert_eq!((status, body.as_slice()), (200, b"ok".as_slice()));
        let err = exchange(connect(&st).unwrap(), &st, "GET", "/health", None, Duration::from_millis(100)).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::TimedOut);
        let req = server.join().unwrap();
        assert!(req.contains("x-surf-token: tok\r\n") && req.contains("content-length: 2\r\n") && req.ends_with("\r\n\r\n{}"));
    }

    #[test]
    fn chunked() {
        let (s, b) = parse_response(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\n3\r\n!!!\r\n0\r\n\r\n");
        assert_eq!((s, b.as_slice()), (200, b"ok!!!".as_slice()));
    }
}
