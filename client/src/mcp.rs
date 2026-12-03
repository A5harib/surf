//! `surf mcp`: MCP server over stdio (JSON-RPC 2.0, one message per line), talking straight to the
//! daemon. Same tools and replies as src/mcp.js, without a resident Node process per client.
//! stdout carries protocol messages only; everything else goes to stderr.

use crate::args::split_batch;
use crate::daemon::Daemon;
use crate::paths::{daemon_script, profile_home, profile_name, Res};
use serde_json::{json, Map, Value};
use std::fs;
use std::io::{self, BufRead, Write};
use std::sync::Arc;

const SUPPORTED: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

fn log(msg: &str) {
    let _ = io::stderr().lock().write_all(format!("[surf-mcp] {msg}\n").as_bytes()); // one write, no interleaving
}

pub fn tools() -> Value {
    let s = |d: &str| json!({ "type": "string", "description": d });
    let b = |d: &str| json!({ "type": "boolean", "description": d });
    json!([
        {
            "name": "surf_open",
            "description": "Open a URL in the shared, logged-in Chrome. Pass snap to get the page back as text.",
            "inputSchema": { "type": "object", "properties": { "url": s("URL or host, e.g. x.com"), "snap": b("Return a snapshot of the page") }, "required": ["url"] }
        },
        {
            "name": "surf_snap",
            "description": "Read the page as text. Interactive elements get refs like @e3 that surf_act and surf_run accept as targets, until the next snap. selector narrows to one part, diff shows only what changed since the last snap.",
            "inputSchema": { "type": "object", "properties": { "selector": s("CSS or text= selector to limit the snapshot"), "diff": b("Only what changed since the last snap"), "max": { "type": "number", "description": "Max elements" } } }
        },
        {
            "name": "surf_act",
            "description": "Act on the page. target is a ref (@e3) or selector. fill/type/select use text, press uses key (Enter, Tab, Control+a), scroll uses target as down|up|top|bottom|@ref and text as pixels. snap returns the new page.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["click", "fill", "type", "press", "select", "check", "uncheck", "hover", "scroll"] },
                    "target": s("Ref like @e3, or a selector"),
                    "text": s("Text, option label, or scroll amount"),
                    "key": s("Key for press"),
                    "enter": b("Press Enter after fill or type"),
                    "snap": b("Return a snapshot after the action")
                },
                "required": ["action"]
            }
        },
        {
            "name": "surf_screenshot",
            "description": "Screenshot the page or one element. Returns the image and its file path.",
            "inputSchema": { "type": "object", "properties": { "full": b("Full page"), "target": s("Ref or selector for one element") } }
        },
        {
            "name": "surf_eval",
            "description": "Run JavaScript in the page and return the result. An expression or a body with return.",
            "inputSchema": { "type": "object", "properties": { "js": s("JavaScript to run") }, "required": ["js"] }
        },
        {
            "name": "surf_fetch",
            "description": "HTTP request that shares the browser's cookies and logins, so it works on signed-in APIs. Returns status and body.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": s("Absolute URL"),
                    "method": { "type": "string", "enum": ["GET", "POST", "PUT", "PATCH", "DELETE"] },
                    "data": s("Request body"),
                    "headers": { "type": "object", "description": "Extra headers, name to value", "additionalProperties": { "type": "string" } }
                },
                "required": ["url"]
            }
        },
        {
            "name": "surf_run",
            "description": "Run several surf commands in one call, split by ;; or newlines, e.g. \"open x.com ;; click @e3 ;; snap\". Also covers tabs, tab, wait, text, html, back, forward, reload, url, title, upload, show (visible window to sign in), hide, status, stop.",
            "inputSchema": { "type": "object", "properties": { "commands": s("Commands separated by ;; or newlines") }, "required": ["commands"] }
        }
    ])
}

fn missing(a: &Value, k: &str) -> bool {
    matches!(a.get(k), None | Some(Value::Null)) || a[k] == ""
}

fn need(a: &Value, keys: &[&str]) -> Res<()> {
    match keys.iter().find(|k| missing(a, k)) {
        Some(k) => Err(format!("missing \"{k}\"")),
        None => Ok(()),
    }
}

/// JS template-literal string of a JSON value (`${a.text}`), for args the daemon reads as strings.
fn js_str(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "null".into(),
        v => v.to_string(),
    }
}

fn cmd(name: &str, args: Vec<String>, flags: Map<String, Value>) -> Value {
    json!({ "cmd": name, "args": args, "flags": flags })
}

fn act_command(a: &Value) -> Res<Value> {
    need(a, &["action"])?;
    let mut flags = Map::new();
    if a["snap"].as_bool() == Some(true) {
        flags.insert("snap".into(), Value::Bool(true));
    }
    if a["enter"].as_bool() == Some(true) {
        flags.insert("enter".into(), Value::Bool(true));
    }
    let action = js_str(&a["action"]);
    Ok(match action.as_str() {
        "click" | "check" | "uncheck" | "hover" => {
            need(a, &["target"])?;
            cmd(&action, vec![js_str(&a["target"])], flags)
        }
        "fill" => {
            need(a, &["target"])?;
            if a.get("text").is_none() {
                return Err("missing \"text\"".into());
            }
            cmd("fill", vec![js_str(&a["target"]), js_str(&a["text"])], flags)
        }
        "select" => {
            need(a, &["target", "text"])?;
            cmd("select", vec![js_str(&a["target"]), js_str(&a["text"])], flags)
        }
        "type" => {
            need(a, &["text"])?;
            if missing(a, "target") {
                cmd("type", vec![js_str(&a["text"])], flags)
            } else {
                flags.insert("into".into(), Value::Bool(true));
                cmd("type", vec![js_str(&a["target"]), js_str(&a["text"])], flags)
            }
        }
        "press" => {
            need(a, &["key"])?;
            cmd("press", vec![js_str(&a["key"])], flags)
        }
        "scroll" => {
            let mut args = vec![if missing(a, "target") { "down".into() } else { js_str(&a["target"]) }];
            if !missing(a, "text") {
                args.push(js_str(&a["text"]));
            }
            cmd("scroll", args, flags)
        }
        _ => return Err(format!("unknown action \"{action}\"")),
    })
}

/// A tool call as daemon commands, plus whether the reply is an image path.
pub fn plan(name: &str, a: &Value) -> Res<Option<(Vec<Value>, bool)>> {
    let one = |c: Value| Ok(Some((vec![c], false)));
    match name {
        "surf_open" => {
            need(a, &["url"])?;
            let mut f = Map::new();
            if a["snap"].as_bool() == Some(true) {
                f.insert("snap".into(), Value::Bool(true));
            }
            one(cmd("open", vec![js_str(&a["url"])], f))
        }
        "surf_snap" => {
            let mut f = Map::new();
            if a["diff"].as_bool() == Some(true) {
                f.insert("diff".into(), Value::Bool(true));
            }
            if !missing(a, "max") && a["max"] != 0 && a["max"] != false {
                f.insert("max".into(), Value::String(js_str(&a["max"])));
            }
            let args = if missing(a, "selector") { vec![] } else { vec![js_str(&a["selector"])] };
            one(cmd("snap", args, f))
        }
        "surf_act" => one(act_command(a)?),
        "surf_screenshot" => {
            let mut f = Map::new();
            if a["full"].as_bool() == Some(true) {
                f.insert("full".into(), Value::Bool(true));
            }
            if !missing(a, "target") {
                f.insert("el".into(), Value::String(js_str(&a["target"])));
            }
            Ok(Some((vec![cmd("screenshot", vec![], f)], true)))
        }
        "surf_eval" => {
            need(a, &["js"])?;
            one(cmd("eval", vec![js_str(&a["js"])], Map::new()))
        }
        "surf_fetch" => {
            need(a, &["url"])?;
            let mut f = Map::new();
            if !missing(a, "method") {
                f.insert("method".into(), Value::String(js_str(&a["method"]).to_uppercase()));
            }
            if a.get("data").is_some_and(|d| !d.is_null()) {
                f.insert("body".into(), Value::String(js_str(&a["data"])));
            }
            if let Some(h) = a["headers"].as_object().filter(|h| !h.is_empty()) {
                f.insert("headers".into(), Value::String(Value::Object(h.clone()).to_string()));
            }
            one(cmd("fetch", vec![js_str(&a["url"])], f))
        }
        "surf_run" => {
            need(a, &["commands"])?;
            let cmds = split_batch(&js_str(&a["commands"]))?;
            if cmds.is_empty() {
                return Err("no commands".into());
            }
            Ok(Some((cmds, false)))
        }
        _ => Ok(None),
    }
}

fn text(t: &str) -> Value {
    json!({ "type": "text", "text": t })
}

pub fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            out.push(if i <= c.len() { T[(n >> (18 - 6 * i) & 63) as usize] as char } else { '=' });
        }
    }
    out
}

pub struct Server {
    /// From `surf mcp --profile x`; None re-resolves each call, so `surf profile use` applies live.
    pub profile: Option<String>,
    pub agent: String,
    pub version: String,
}

impl Server {
    fn daemon(&self) -> Res<Daemon> {
        let name = match &self.profile {
            Some(n) => n.clone(),
            None => profile_name(None)?,
        };
        Ok(Daemon::new(profile_home(&name)))
    }

    fn call_tool(&self, name: &str, args: &Value) -> Res<Value> {
        let Some((cmds, image)) = plan(name, args)? else { return Err(format!("unknown tool \"{name}\"")) };
        let d = self.daemon()?;
        // "stop" on a daemon that is not running should not start one just to stop it.
        if cmds.len() == 1 && cmds[0]["cmd"] == "stop" && d.read().is_none() {
            return Ok(json!({ "content": [text("not running")] }));
        }
        let reply = d.send(&cmds, &self.agent)?;
        let mut content = Vec::new();
        let mut is_error = false;
        for r in reply["results"].as_array().into_iter().flatten() {
            if r["ok"] != Value::Bool(true) {
                is_error = true;
                content.push(text(&format!("error: {}", js_str(&r["error"]))));
                continue;
            }
            if image {
                if let Some(path) = r["out"].as_str() {
                    if let Ok(bytes) = fs::read(path) {
                        let lower = path.to_lowercase();
                        let mime = if lower.ends_with(".jpg") || lower.ends_with(".jpeg") { "image/jpeg" } else { "image/png" };
                        content.push(json!({ "type": "image", "data": base64(&bytes), "mimeType": mime }));
                        content.push(text(path));
                        continue;
                    }
                }
            }
            let t = match r.get("out") {
                Some(Value::String(s)) => s.clone(),
                None | Some(Value::Null) => String::new(),
                Some(v) => serde_json::to_string_pretty(v).unwrap_or_default(),
            };
            if !t.is_empty() {
                content.push(text(&t));
            }
        }
        if content.is_empty() {
            content.push(text("ok"));
        }
        Ok(if is_error { json!({ "content": content, "isError": true }) } else { json!({ "content": content }) })
    }

    /// Result or (code, message) for one request.
    pub fn handle(&self, method: &str, params: &Value) -> Result<Value, (i64, String)> {
        match method {
            "initialize" => {
                let want = params["protocolVersion"].as_str().unwrap_or("");
                let v = if SUPPORTED.contains(&want) { want } else { SUPPORTED[0] };
                Ok(json!({ "protocolVersion": v, "capabilities": { "tools": {} }, "serverInfo": { "name": "surf", "version": self.version } }))
            }
            "ping" => Ok(json!({})),
            "tools/list" => Ok(json!({ "tools": tools() })),
            "tools/call" => {
                let name = params["name"].as_str().unwrap_or("");
                if !tools().as_array().unwrap().iter().any(|t| t["name"] == name) {
                    return Err((-32602, format!("unknown tool \"{}\"", js_str(&params["name"]))));
                }
                let args = if params["arguments"].is_object() { params["arguments"].clone() } else { json!({}) };
                Ok(self.call_tool(name, &args).unwrap_or_else(|e| {
                    json!({ "content": [text(&format!("error: {}", e.lines().next().unwrap_or("")))], "isError": true })
                }))
            }
            _ => Err((-32601, format!("method not found: {method}"))),
        }
    }

    /// The reply line for one message, or None for notifications and responses.
    pub fn on_message(&self, msg: &Value) -> Option<Value> {
        let Some(method) = msg.get("method").and_then(Value::as_str) else {
            if msg.is_object() && msg.get("id").is_some() && msg.get("method").is_none() {
                return None; // a response to us; we send no requests
            }
            let id = msg.get("id").cloned().unwrap_or(Value::Null);
            return Some(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32600, "message": "invalid request" } }));
        };
        let id = msg.get("id").cloned().unwrap_or(Value::Null);
        if id.is_null() {
            if !method.starts_with("notifications/") {
                log(&format!("ignored notification {method}"));
            }
            return None;
        }
        Some(match self.handle(method, &msg["params"]) {
            Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
            Err((code, message)) => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }),
        })
    }
}

fn out(v: &Value) {
    let mut o = io::stdout().lock();
    let _ = o.write_all(format!("{v}\n").as_bytes()).and_then(|_| o.flush());
}

/// Lines to messages. A parse error answers -32700; a batch array handles each entry.
pub fn decode(line: &str) -> Result<Vec<Value>, Value> {
    match serde_json::from_str::<Value>(line) {
        Ok(Value::Array(a)) => Ok(a),
        Ok(v) => Ok(vec![v]),
        Err(_) => Err(json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": "parse error" } })),
    }
}

pub fn version() -> String {
    let pkg = daemon_script().parent().map(|d| d.join("..").join("package.json"));
    pkg.and_then(|p| fs::read(p).ok())
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| v["version"].as_str().map(String::from))
        .unwrap_or_else(|| "0.1.0".into())
}

pub fn serve(server: Server) -> Res<i32> {
    let server = Arc::new(server);
    match server.daemon() {
        Ok(d) => log(&format!("ready, profile {} at {}", server.profile.clone().unwrap_or_else(|| profile_name(None).unwrap_or_default()), d.home.display())),
        Err(e) => log(&format!("ready, but {e}")),
    }
    let mut pending = Vec::new();
    for line in io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let msgs = match decode(&line) {
            Ok(m) => m,
            Err(e) => {
                out(&e);
                continue;
            }
        };
        for msg in msgs {
            // Tool calls can take minutes (handoff); run each on its own thread so ping still answers.
            if msg.get("method").and_then(Value::as_str) == Some("tools/call") {
                let s = Arc::clone(&server);
                pending.push(std::thread::spawn(move || {
                    if let Some(r) = s.on_message(&msg) {
                        out(&r);
                    }
                }));
            } else if let Some(r) = server.on_message(&msg) {
                out(&r);
            }
        }
        pending.retain(|h| !h.is_finished());
    }
    log("stdin closed");
    for h in pending {
        let _ = h.join();
    }
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server() -> Server {
        Server { profile: Some("default".into()), agent: String::new(), version: "9.9.9".into() }
    }

    #[test]
    fn framing() {
        let s = server();
        let init = s.on_message(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}})).unwrap();
        assert_eq!(init["id"], 1);
        assert_eq!(init["result"]["protocolVersion"], "2025-06-18");
        assert_eq!(init["result"]["serverInfo"]["version"], "9.9.9");
        let old = s.on_message(&json!({"jsonrpc":"2.0","id":"a","method":"initialize","params":{"protocolVersion":"1999"}})).unwrap();
        assert_eq!(old["result"]["protocolVersion"], SUPPORTED[0]);
        assert_eq!(s.on_message(&json!({"jsonrpc":"2.0","method":"notifications/initialized"})), None);
        assert_eq!(s.on_message(&json!({"jsonrpc":"2.0","id":5,"result":{}})), None, "responses are ignored");
        let list = s.on_message(&json!({"jsonrpc":"2.0","id":2,"method":"tools/list"})).unwrap();
        let names: Vec<&str> = list["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["surf_open", "surf_snap", "surf_act", "surf_screenshot", "surf_eval", "surf_fetch", "surf_run"]);
        let nf = s.on_message(&json!({"jsonrpc":"2.0","id":3,"method":"nope"})).unwrap();
        assert_eq!(nf["error"]["code"], -32601);
        let bad = s.on_message(&json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"surf_x"}})).unwrap();
        assert_eq!(bad["error"]["code"], -32602);
        let inv = s.on_message(&json!(42)).unwrap();
        assert_eq!(inv["error"]["code"], -32600);
        assert_eq!(decode("{oops").unwrap_err()["error"]["code"], -32700);
        assert_eq!(decode(r#"[{"id":1},{"id":2}]"#).unwrap().len(), 2);
        // A bad argument is a tool error, not a protocol error.
        let miss = s.on_message(&json!({"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"surf_open","arguments":{}}})).unwrap();
        assert_eq!(miss["result"]["isError"], true);
        assert_eq!(miss["result"]["content"][0]["text"], "error: missing \"url\"");
    }

    #[test]
    fn plans() {
        let p = |n: &str, a: Value| plan(n, &a).unwrap().unwrap().0;
        assert_eq!(p("surf_open", json!({"url":"x.com","snap":true}))[0], json!({"cmd":"open","args":["x.com"],"flags":{"snap":true}}));
        assert_eq!(p("surf_snap", json!({"max": 50, "diff": true}))[0]["flags"], json!({"diff":true,"max":"50"}));
        assert_eq!(p("surf_act", json!({"action":"type","target":"@e1","text":"hi","enter":true}))[0],
            json!({"cmd":"type","args":["@e1","hi"],"flags":{"enter":true,"into":true}}));
        assert_eq!(p("surf_act", json!({"action":"scroll"}))[0]["args"], json!(["down"]));
        assert_eq!(p("surf_screenshot", json!({"target":"@e2"}))[0]["flags"], json!({"el":"@e2"}));
        assert_eq!(p("surf_fetch", json!({"url":"https://a/x","method":"post","data":"{}","headers":{"X-A":"1"}}))[0],
            json!({"cmd":"fetch","args":["https://a/x"],"flags":{"method":"POST","body":"{}","headers":"{\"X-A\":\"1\"}"}}));
        assert_eq!(p("surf_run", json!({"commands":"open a ;; snap"})).len(), 2);
        assert!(plan("surf_run", &json!({"commands":"# only a comment"})).is_err());
        assert!(plan("surf_act", &json!({"action":"fly"})).unwrap_err().contains("unknown action"));
        assert!(plan("surf_x", &json!({})).unwrap().is_none());
    }

    #[test]
    fn base64_vectors() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
        assert_eq!(base64(&[0xff, 0xfe, 0x00]), "//4A");
    }
}
