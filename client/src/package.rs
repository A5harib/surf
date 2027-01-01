//! Surf in one file. scripts/package.mjs appends everything surf needs (its code, Node, the Bitwarden CLI) to this
//! exe. Running that file installs or updates surf; nothing is fetched and no git checkout is involved.
//!
//!   <root>/bin/surf.exe            this exe without the payload, on PATH
//!   <root>/app/<version>/          node, src, spec, node_modules, bin/bw
//!   <root>/current                 the version in use, one line
//!
//! Each version has its own folder, because Windows keeps a running node.exe locked.
//! Payload: zstd( str version, then per file: str path, u8 executable, u64 size, bytes; then an empty str ).
//! str is a u32 length and UTF-8. Footer: u64 payload length, its SHA-256, the magic. Integers are little endian.

use crate::paths::{installed_node, Res};
use crate::sha256;
use std::fs::{self, File};
use std::io::{self, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::process::Command;

const MAGIC: &[u8; 8] = b"SURFPKG1";
const FOOTER: u64 = 48;

pub struct Payload {
    exe: PathBuf,
    start: u64,
    len: u64,
    sha: [u8; 32],
}

/// The payload of `exe`, or None for the plain client.
pub fn find(exe: &Path) -> Option<Payload> {
    let mut f = File::open(exe).ok()?;
    let size = f.metadata().ok()?.len();
    let mut foot = [0u8; FOOTER as usize];
    f.seek(SeekFrom::Start(size.checked_sub(FOOTER)?)).ok()?;
    f.read_exact(&mut foot).ok()?;
    if &foot[40..] != MAGIC {
        return None;
    }
    let len = u64::from_le_bytes(foot[..8].try_into().ok()?);
    let start = size.checked_sub(FOOTER)?.checked_sub(len)?;
    Some(Payload { exe: exe.to_path_buf(), start, len, sha: foot[8..40].try_into().ok()? })
}

fn err(what: &str, p: &Path, e: io::Error) -> String {
    format!("could not {what} {}: {e}", p.display())
}

fn read_str(r: &mut impl Read) -> io::Result<String> {
    let mut n = [0u8; 4];
    r.read_exact(&mut n)?;
    let n = u32::from_le_bytes(n) as usize;
    if n > 4096 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "bad name in the package"));
    }
    let mut b = vec![0; n];
    r.read_exact(&mut b)?;
    String::from_utf8(b).map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "bad name in the package"))
}

fn plain(rel: &str) -> bool {
    !rel.is_empty() && Path::new(rel).components().all(|c| matches!(c, Component::Normal(_)))
}

/// Unpacks into <root>/app/<version> and returns the version. Files already there with the right size are kept, so a
/// stopped or repeated install finishes the folder. Nothing uses it until <root>/current names it.
fn unpack(data: &[u8], root: &Path) -> Res<String> {
    let bad = |e: io::Error| format!("this surf file is damaged, download it again ({e})");
    let mut r = BufReader::with_capacity(1 << 20, ruzstd::decoding::StreamingDecoder::new(data).map_err(|e| bad(io::Error::other(e.to_string())))?);
    let version = read_str(&mut r).map_err(bad)?;
    if !plain(&version) || version.contains(['/', '\\']) {
        return Err("this surf file is damaged, download it again (bad version)".into());
    }
    let dir = root.join("app").join(&version);
    loop {
        let rel = read_str(&mut r).map_err(bad)?;
        if rel.is_empty() {
            break;
        }
        if !plain(&rel) {
            return Err(format!("this surf file is damaged, download it again (bad path {rel})"));
        }
        let mut head = [0u8; 9];
        r.read_exact(&mut head).map_err(bad)?;
        let size = u64::from_le_bytes(head[1..].try_into().unwrap());
        let file = dir.join(&rel);
        let mut body = (&mut r).take(size);
        if fs::metadata(&file).is_ok_and(|m| m.len() == size) {
            io::copy(&mut body, &mut io::sink()).map_err(bad)?;
            continue;
        }
        if let Some(p) = file.parent() {
            fs::create_dir_all(p).map_err(|e| err("create", p, e))?;
        }
        let mut f = File::create(&file).map_err(|e| err("write", &file, e))?;
        if io::copy(&mut body, &mut f).map_err(|e| err("write", &file, e))? != size {
            return Err("this surf file is damaged, download it again (cut short)".into());
        }
        #[cfg(unix)]
        if head[0] == 1 {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&file, fs::Permissions::from_mode(0o755));
        }
    }
    Ok(version)
}

/// Virus scanners hold a file for a moment after it is written, which makes a rename fail.
fn rename(from: &Path, to: &Path) -> io::Result<()> {
    for _ in 0..20 {
        if fs::rename(from, to).is_ok() {
            return Ok(());
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    fs::rename(from, to)
}

/// Replaces an exe that may be running: Windows lets a running one be renamed, not overwritten.
pub fn replace_exe(to: &Path, bytes: &[u8]) -> Res<()> {
    let dir = to.parent().ok_or("no folder for surf")?;
    fs::create_dir_all(dir).map_err(|e| err("create", dir, e))?;
    if fs::read(to).is_ok_and(|old| old == bytes) {
        return Ok(());
    }
    let new = to.with_extension(format!("new-{}", std::process::id()));
    fs::write(&new, bytes).map_err(|e| err("write", &new, e))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&new, fs::Permissions::from_mode(0o755));
    }
    if fs::rename(&new, to).is_ok() {
        return Ok(());
    }
    let old = to.with_extension(format!("old-{}", std::process::id()));
    rename(to, &old).map_err(|e| err("replace", to, e))?;
    if let Err(e) = rename(&new, to) {
        let _ = fs::rename(&old, to);
        return Err(err("replace", to, e));
    }
    let _ = fs::remove_file(&old);
    Ok(())
}

/// Installs the payload, then lets src/install.js do the rest (PATH, shortcuts, agents, sign-in page).
pub fn install(p: &Payload, root: &Path, args: &[String]) -> Res<i32> {
    println!("Installing Surf in {}", root.display());
    let mut f = File::open(&p.exe).map_err(|e| err("read", &p.exe, e))?;
    let mut client = vec![0; p.start as usize];
    let mut data = vec![0; p.len as usize];
    f.read_exact(&mut client).and_then(|_| f.read_exact(&mut data)).map_err(|e| err("read", &p.exe, e))?;
    if sha256::digest(&data) != p.sha {
        return Err("this surf file is damaged, download it again (checksum)".into());
    }
    let version = unpack(&data, root)?;
    drop(data);
    let exe = root.join("bin").join(if cfg!(windows) { "surf.exe" } else { "surf" });
    replace_exe(&exe, &client)?;
    let cur = root.join("current");
    let tmp = root.join(format!("current.{}", std::process::id()));
    fs::File::create(&tmp).and_then(|mut f| f.write_all(version.as_bytes())).map_err(|e| err("write", &tmp, e))?;
    rename(&tmp, &cur).map_err(|e| err("write", &cur, e))?;
    let app = root.join("app").join(&version);
    let status = Command::new(installed_node(&app)).arg(app.join("src").join("install.js")).arg("--root").arg(root).args(args).status();
    status.map(|s| s.code().unwrap_or(1)).map_err(|e| format!("could not finish the install: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;

    #[test]
    fn paths_stay_inside() {
        assert!(plain("src/daemon.js") && plain("0.2.0+ab"));
        assert!(!plain("") && !plain("../x") && !plain("/x") && !plain("a/../../x") && !plain("C:\\x"));
    }

    #[test]
    fn no_payload_in_a_plain_exe() {
        let f = env::temp_dir().join(format!("surf-plain-{}", std::process::id()));
        fs::write(&f, b"short").unwrap();
        assert!(find(&f).is_none());
        fs::write(&f, vec![7u8; 500]).unwrap();
        assert!(find(&f).is_none());
        let _ = fs::remove_file(&f);
    }
}
