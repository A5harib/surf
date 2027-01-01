//! Native client for the surf daemon. Behaves like bin/surf.js, minus the ~50-80ms Node boot
//! that every agent call would otherwise pay. status, profile, doctor and mcp never start Node.

mod args;
mod daemon;
mod doctor;
mod ipc;
mod mcp;
mod package;
mod paths;
mod profiles;
mod sha256;
mod spec;

/// VALUE_FLAGS, RESERVED_NAMES, ALIASES, LOCAL_COMMANDS, SPEC_HASH, help: generated from spec/*.json.
#[allow(dead_code)]
mod gen {
    include!(concat!(env!("OUT_DIR"), "/spec_gen.rs"));
}

use args::{canonical, fix_msys, msys_root, parse_pos, read_stdin, split_batch, take_body, truthy};
use daemon::Daemon;
use paths::{agent_name, daemon_script, help_text, node, profile_home, profile_name, valid_name, Res};
use serde_json::{json, Value};
use std::env;
use std::io::{self, Write};
use std::process::Command;
use std::time::Duration;

/// Commands the client runs itself, before any daemon is involved.
const CLIENT_LOCAL: &[&str] = &["mcp", "setup", "do", "profile", "profiles", "doctor", "remote", "update"];

// ---------- output ----------

fn write_out(bytes: &[u8]) {
    let mut o = io::stdout().lock();
    let _ = o.write_all(bytes).and_then(|_| o.flush());
}

fn write_err(text: &str) {
    let _ = io::stderr().lock().write_all(text.as_bytes());
}

/// Prints one local result the way the daemon's would print.
fn say(out: &str, json_mode: bool) {
    if json_mode {
        write_out(format!("{}\n", json!({ "ok": true, "out": out, "ms": 0 })).as_bytes());
    } else {
        write_out(format!("{out}\n").as_bytes());
    }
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

/// Runs a sibling Node script with the raw argv after the command word, same as the LOCAL table
/// in bin/surf.js. SURF_HOME stays the base dir (profiles live under it).
fn run_node(script: &str, lead: &[&str], rest: &[String]) -> Res<i32> {
    let path = daemon_script().with_file_name(script);
    if !path.exists() {
        return Err(format!("{} not found", path.display()));
    }
    let status = Command::new(node()).arg(&path).args(lead).args(rest).status();
    status.map(|s| s.code().unwrap_or(1)).map_err(|e| format!("could not start node: {e}"))
}

/// `surf stop --force`: ask nicely for 10 s, then kill the daemon process (and, on Windows, its tree).
fn force_stop(d: &Daemon) -> String {
    let Some(st) = d.read() else { return "not running".into() };
    let Some(pid) = st.pid.filter(|p| ipc::pid_alive(*p)) else {
        let _ = std::fs::remove_file(&d.state);
        return "not running (removed a stale daemon.json)".into();
    };
    if ipc::health(&st).is_some() && d.stop(&st, Duration::from_secs(10)) {
        return "stopped".into();
    }
    let killed = if cfg!(windows) {
        Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).output().is_ok_and(|o| o.status.success())
    } else {
        Command::new("kill").args(["-9", &pid.to_string()]).status().is_ok_and(|s| s.success())
    };
    if killed || !ipc::pid_alive(pid) {
        let _ = std::fs::remove_file(&d.state);
        format!("stopped (killed daemon pid {pid})")
    } else {
        format!("could not kill daemon pid {pid}; end it in the task manager")
    }
}

// ---------- main ----------

fn run() -> Res<i32> {
    let argv: Vec<String> = env::args_os().skip(1).map(|a| a.to_string_lossy().into_owned()).collect();
    if let Some(p) = env::current_exe().ok().and_then(|exe| package::find(&exe)) {
        return package::install(&p, &paths::install_root(), &argv);
    }
    let parsed = parse_pos(&argv);
    // Everything after the command word, by its real argv index (`surf --profile mcp mcp` included).
    let rest: Vec<String> = parsed.pos.first().map(|&i| argv[i + 1..].to_vec()).unwrap_or_default();
    let (mut args, mut flags) = (parsed.args, parsed.flags);
    let mut cmd = if args.is_empty() { String::new() } else { args.remove(0) };
    if cmd == "help" || truthy(flags.get("help")) {
        write_out(&help_text());
        return Ok(0);
    }
    // Bare `surf` opens the browser for the person; `surf <profile>` opens that profile.
    let is_local = CLIENT_LOCAL.contains(&cmd.as_str());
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
    let explicit = truthy(pick);
    flags.shift_remove("profile");
    flags.shift_remove("session");
    let json_mode = truthy(flags.get("json"));

    if is_local {
        if explicit {
            // Local commands resolve the profile again; pass the explicit one down by name.
            env::set_var("SURF_PROFILE", &name);
            env::set_var("SURF_SESSION", "");
        }
        return match cmd.as_str() {
            "profile" | "profiles" => match profiles::run(&rest)? {
                profiles::Outcome::Done(out) => {
                    write_out(format!("{out}\n").as_bytes());
                    Ok(0)
                }
                profiles::Outcome::Usage => {
                    write_out(profiles::USAGE.as_bytes());
                    Ok(0)
                }
                profiles::Outcome::Delegate => run_node("profiles.js", &[], &rest),
            },
            "mcp" => {
                let agent = agent_name(flags.get("agent"))?;
                mcp::serve(mcp::Server { profile: explicit.then(|| name.clone()), agent, version: mcp::version() })
            }
            "doctor" => {
                let r = doctor::run(&name, truthy(flags.get("fix")));
                write_out(format!("{}\n", r.lines.join("\n")).as_bytes());
                if r.problems > 0 {
                    write_err(&format!("{} problem{} found\n", r.problems, if r.problems == 1 { "" } else { "s" }));
                }
                Ok(if r.problems > 0 { 1 } else { 0 })
            }
            "remote" => run_node("remote.js", &[], &rest),
            "update" => run_node("update.js", &[], &rest),
            _ => run_node("agents.js", &[cmd.as_str()], &rest), // setup, do
        };
    }

    // `surf do --agent codex` (local) means something else; only daemon commands take an agent id.
    let agent = agent_name(flags.get("agent"))?;
    flags.shift_remove("agent");
    let d = Daemon::new(home.clone());

    match canonical(&cmd) {
        "stop" if truthy(flags.get("force")) => {
            say(&force_stop(&d), json_mode);
            return Ok(0);
        }
        // Nothing to stop, report, or check: never boot a browser for these.
        "stop" | "done" if d.up().is_none() => {
            say("not running", json_mode);
            return Ok(0);
        }
        "status" if d.up().is_none() => {
            say(&format!("browser: not running\nprofile: {name}\nhome: {}", home.display()), json_mode);
            return Ok(0);
        }
        "auth" if args.first().is_some_and(|a| a == "status") && d.up().is_none() => {
            say(&doctor::auth_offline(&name, &home), json_mode);
            return Ok(0);
        }
        _ => {}
    }

    if let Some(root) = msys_root() {
        fix_msys(&cmd, &mut args, &mut flags, &root);
    }
    let is_body_cmd = matches!(canonical(&cmd), "eval" | "batch");
    let body = if is_body_cmd { take_body(&mut args, &mut flags, &mut read_stdin)? } else { None };

    let cmds = if cmd == "batch" {
        let text = match body {
            Some(b) => b,
            None if args.is_empty() => read_stdin(),
            None => args.join(" "),
        };
        let mut cmds = split_batch(&text)?;
        if truthy(flags.get("continue")) {
            for c in &mut cmds {
                c["flags"]["continue"] = Value::Bool(true);
            }
        }
        cmds
    } else {
        if let Some(b) = body {
            args = vec![b];
        }
        vec![json!({ "cmd": cmd, "args": args, "flags": flags })]
    };

    let reply = d.send(&cmds, &agent)?;
    let Some(results) = reply["results"].as_array() else {
        return Err("daemon sent a malformed reply, see daemon.log".into());
    };
    Ok(if print(results, json_mode, &cmds) { 0 } else { 1 })
}

#[cfg(test)]
mod tests {
    #[test]
    fn spec_local_commands_are_handled() {
        // Every `local: true` command in the spec must be something this client runs itself.
        for c in crate::gen::LOCAL_COMMANDS {
            assert!(super::CLIENT_LOCAL.contains(c) || matches!(*c, "help" | "batch"), "{c} is local in the spec but not here");
        }
    }

    #[test]
    fn labels() {
        let c = serde_json::json!({"cmd":"open","args":["x".repeat(41)]});
        assert_eq!(super::label(&c), format!("[open {}\u{2026}]", "x".repeat(39)));
        assert_eq!(super::label(&serde_json::json!({"cmd":"snap","args":[]})), "[snap]");
    }
}

fn main() {
    let code = run().unwrap_or_else(|e| {
        write_err(&format!("error: {e}\n"));
        1
    });
    std::process::exit(code);
}
