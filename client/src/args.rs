//! Command-line parsing, batch splitting, and shell repairs (Git Bash path mangling, PowerShell quoting).

use crate::gen;
use crate::paths::{env_nonempty, is_ws, Res};
use serde_json::{json, Map, Value};
use std::fs;
use std::io::{self, Read};

pub type Flags = Map<String, Value>;

pub struct Parsed {
    pub args: Vec<String>,
    pub flags: Flags,
    /// argv index of each entry in `args`, so `argv[pos[0] + 1..]` is everything after the command word.
    pub pos: Vec<usize>,
}

/// Same rules as `parse()` in src/client.js: `--k=v`, value flags, bare booleans, `--` terminator.
pub fn parse_pos(argv: &[String]) -> Parsed {
    let mut p = Parsed { args: Vec::new(), flags: Flags::new(), pos: Vec::new() };
    let mut i = 0;
    while i < argv.len() {
        let a = &argv[i];
        if a == "--" {
            p.args.extend(argv[i + 1..].iter().cloned());
            p.pos.extend(i + 1..argv.len());
            break;
        }
        if a.starts_with("--") && a.len() > 2 {
            if let Some(eq) = a.find('=') {
                p.flags.insert(a[2..eq].to_string(), Value::String(a[eq + 1..].to_string()));
            } else if gen::VALUE_FLAGS.contains(&&a[2..]) && i + 1 < argv.len() && !argv[i + 1].starts_with("--") {
                i += 1;
                p.flags.insert(a[2..].to_string(), Value::String(argv[i].clone()));
            } else {
                p.flags.insert(a[2..].to_string(), Value::Bool(true));
            }
        } else {
            p.args.push(a.clone());
            p.pos.push(i);
        }
        i += 1;
    }
    p
}

pub fn parse(argv: &[String]) -> (Vec<String>, Flags) {
    let p = parse_pos(argv);
    (p.args, p.flags)
}

/// JS truthiness for the only values a flag can hold: `true` or a string.
pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) => !s.is_empty(),
        _ => false,
    }
}

pub fn canonical(cmd: &str) -> &str {
    gen::ALIASES.iter().find(|(a, _)| *a == cmd).map_or(cmd, |(_, n)| n)
}

// ---------- batch ----------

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

pub fn split_batch(text: &str) -> Res<Vec<Value>> {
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

// ---------- bodies from stdin or a file ----------

fn strip_bom(s: String) -> String {
    s.strip_prefix('\u{feff}').map(String::from).unwrap_or(s) // PowerShell 5.1 writes files with a BOM
}

pub fn read_stdin() -> String {
    let mut raw = Vec::new();
    let _ = io::stdin().read_to_end(&mut raw);
    strip_bom(String::from_utf8_lossy(&raw).into_owned())
}

/// For eval/js/batch: `--file <path>` or a lone `-` (stdin) replaces the inline body, so a shell
/// that mangles quotes (PowerShell 5.1) never touches the JavaScript.
/// Returns the body text, or None when the body is inline. `stdin` is injected for tests.
pub fn take_body(args: &mut Vec<String>, flags: &mut Flags, stdin: &mut dyn FnMut() -> String) -> Res<Option<String>> {
    let path = match flags.shift_remove("file") {
        Some(Value::String(p)) if !p.is_empty() => Some(p),
        Some(Value::Bool(true)) | Some(Value::String(_)) => {
            // `--file x.js`: file is not a value flag, so the path landed in args
            if args.is_empty() {
                return Err("--file needs a path, e.g. --file snippet.js".into());
            }
            Some(args.remove(0))
        }
        _ => None,
    };
    if let Some(p) = path {
        let p = if p == "-" { return Ok(Some(stdin())) } else { p };
        return fs::read(&p).map(|b| Some(strip_bom(String::from_utf8_lossy(&b).into_owned()))).map_err(|e| format!("cannot read {p}: {e}"));
    }
    if args.len() == 1 && args[0] == "-" {
        args.clear();
        return Ok(Some(stdin()));
    }
    Ok(None)
}

// ---------- Git Bash (MSYS) path mangling ----------

/// Git's install dir when running under Git Bash, as `C:/Program Files/Git`. MSYS rewrites any
/// argument that starts with `/` into a Windows path under it before surf sees it.
pub fn msys_root() -> Option<String> {
    env_nonempty("MSYSTEM")?;
    if env_nonempty("MSYS_NO_PATHCONV").is_some() {
        return None; // the person turned conversion off
    }
    let from = |v: String| {
        let mut p = v.replace('\\', "/").trim_end_matches('/').to_string();
        for tail in ["/usr/bin", "/mingw64/bin", "/mingw32/bin", "/bin", "/cmd", "/mingw64", "/mingw32", "/ucrt64", "/clang64"] {
            if p.to_ascii_lowercase().ends_with(tail) {
                p.truncate(p.len() - tail.len());
                break;
            }
        }
        (p.len() > 2 && p.as_bytes()[1] == b':').then_some(p)
    };
    env_nonempty("MINGW_PREFIX").and_then(from).or_else(|| env_nonempty("EXEPATH").and_then(from)).or(Some("C:/Program Files/Git".into()))
}

/// `C:/Program Files/Git/dashboard` -> `/dashboard`. With `drive`, also `X:/y` -> `/x/y`
/// (MSYS reads `/x/...` as drive x), for flags that can never hold a Windows path.
pub fn unmangle(v: &str, root: &str, drive: bool) -> Option<String> {
    let head = v.get(..root.len()).unwrap_or("");
    if head.replace('\\', "/").eq_ignore_ascii_case(root) {
        let rest = &v[root.len()..];
        if rest.is_empty() {
            return Some("/".into());
        }
        if rest.starts_with('/') || rest.starts_with('\\') {
            return Some(rest.replace('\\', "/"));
        }
    }
    unmangle_drive(v, drive)
}

fn unmangle_drive(v: &str, drive: bool) -> Option<String> {
    let b = v.as_bytes();
    (drive && b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'/')
        .then(|| format!("/{}{}", (b[0] as char).to_ascii_lowercase(), &v[2..]))
}

/// Flags that hold URLs, globs or text, never a local file. `drive` marks the ones where `X:/` is impossible.
const MSYS_FLAGS: &[(&str, bool)] = &[
    ("url", true), ("path", true), ("filter", true), ("origin", true), ("domain", false), ("text", false), ("gone", false), ("el", false),
    ("header", false),
];
/// Commands whose positional args are URLs or globs.
const MSYS_CMDS: &[&str] = &["open", "tab", "wait", "request", "route", "unroute", "body"];

pub fn fix_msys(cmd: &str, args: &mut [String], flags: &mut Flags, root: &str) {
    for (k, drive) in MSYS_FLAGS {
        if let Some(Value::String(v)) = flags.get_mut(*k) {
            if let Some(fixed) = unmangle(v, root, *drive) {
                *v = fixed;
            }
        }
    }
    if MSYS_CMDS.contains(&canonical(cmd)) {
        for a in args.iter_mut() {
            if let Some(fixed) = unmangle(a, root, false) {
                *a = fixed;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn parse_rules() {
        let p = parse_pos(&v(&["click", "@e3", "--timeout", "5", "--snap", "--max=10", "--wait", "--load"]));
        assert_eq!(p.args, v(&["click", "@e3"]));
        assert_eq!(p.flags["timeout"], "5");
        assert_eq!(p.flags["snap"], true);
        assert_eq!(p.flags["max"], "10");
        assert_eq!(p.flags["wait"], true, "a value flag does not eat a following --flag");
        assert_eq!(p.flags["load"], true);
        let p = parse_pos(&v(&["eval", "--", "--x", "y"]));
        assert_eq!((p.args, p.pos), (v(&["eval", "--x", "y"]), vec![0, 2, 3]));
    }

    #[test]
    fn command_index_skips_flag_values() {
        // `surf --profile mcp mcp`: the command is the second "mcp", argv index 2.
        let argv = v(&["--profile", "mcp", "mcp", "--agent", "x"]);
        let p = parse_pos(&argv);
        assert_eq!(p.args, v(&["mcp"]));
        assert_eq!(p.pos[0], 2);
        assert_eq!(&argv[p.pos[0] + 1..], &v(&["--agent", "x"])[..]);
        let argv = v(&["--profile", "profile", "profile", "use", "profile"]);
        let p = parse_pos(&argv);
        assert_eq!(&argv[p.pos[0] + 1..], &v(&["use", "profile"])[..]);
    }

    #[test]
    fn batch_split() {
        let c = split_batch("open x.com ;; click \"a b\" --snap\n# note\nfill @e1 'it''s'").unwrap();
        assert_eq!(c.len(), 3);
        assert_eq!(c[1]["args"][0], "a b");
        assert_eq!(c[1]["flags"]["snap"], true);
        assert_eq!(c[2]["args"], json!(["@e1", "it", "s"]));
    }

    #[test]
    fn body_from_file_and_stdin() {
        let f = std::env::temp_dir().join(format!("surf-body-{}.js", std::process::id()));
        fs::write(&f, "\u{feff}return \"q\" + 'x'").unwrap();
        let mut stdin = || "from stdin".to_string();
        let (mut args, mut flags) = parse(&v(&["--file", f.to_str().unwrap()]));
        assert_eq!(take_body(&mut args, &mut flags, &mut stdin).unwrap().as_deref(), Some("return \"q\" + 'x'"));
        assert!(args.is_empty() && !flags.contains_key("file"));
        let (mut args, mut flags) = parse(&v(&[&format!("--file={}", f.display())]));
        assert!(take_body(&mut args, &mut flags, &mut stdin).unwrap().is_some());
        let (mut args, mut flags) = parse(&v(&["-"]));
        assert_eq!(take_body(&mut args, &mut flags, &mut stdin).unwrap().as_deref(), Some("from stdin"));
        let (mut args, mut flags) = parse(&v(&["--file", "-"]));
        assert_eq!(take_body(&mut args, &mut flags, &mut stdin).unwrap().as_deref(), Some("from stdin"));
        let (mut args, mut flags) = parse(&v(&["document.title"]));
        assert_eq!(take_body(&mut args, &mut flags, &mut stdin).unwrap(), None);
        assert_eq!(args, v(&["document.title"]));
        let (mut args, mut flags) = parse(&v(&["--file"]));
        assert!(take_body(&mut args, &mut flags, &mut stdin).is_err());
        let (mut args, mut flags) = parse(&v(&["--file", "no/such/file.js"]));
        assert!(take_body(&mut args, &mut flags, &mut stdin).unwrap_err().contains("cannot read"));
        let _ = fs::remove_file(f);
    }

    #[test]
    fn msys_unmangling() {
        let root = "C:/Program Files/Git";
        assert_eq!(unmangle("C:/Program Files/Git/dashboard", root, false).as_deref(), Some("/dashboard"));
        assert_eq!(unmangle("c:/program files/git/a/b?x=1", root, false).as_deref(), Some("/a/b?x=1"));
        assert_eq!(unmangle(r"C:\Program Files\Git\x", root, false).as_deref(), Some("/x"));
        assert_eq!(unmangle("C:/Program Files/Git", root, false).as_deref(), Some("/"));
        assert_eq!(unmangle("C:/Program Files/Github/x", root, false), None);
        assert_eq!(unmangle("X:/y", root, true).as_deref(), Some("/x/y"));
        assert_eq!(unmangle("X:/y", root, false), None);
        assert_eq!(unmangle("https://a.com/x", root, true), None);
        assert_eq!(unmangle("**/x", root, true), None);

        let (mut args, mut flags) = parse(&v(&["C:/Program Files/Git/login", "--url", "X:/y", "--out", "C:/Program Files/Git/o.png"]));
        fix_msys("goto", &mut args, &mut flags, root);
        assert_eq!(args, v(&["/login"]), "alias resolves to open");
        assert_eq!(flags["url"], "/x/y");
        assert_eq!(flags["out"], "C:/Program Files/Git/o.png", "file flags stay");
        let mut shot = v(&["C:/Program Files/Git/tmp/a.png"]);
        fix_msys("screenshot", &mut shot, &mut Flags::new(), root);
        assert_eq!(shot, v(&["C:/Program Files/Git/tmp/a.png"]), "file args stay");
    }
}
