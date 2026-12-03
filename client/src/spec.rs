//! Loads spec/*.json the same way src/spec.js does. Shared by build.rs (compile-time codegen)
//! and the client (runtime check that the daemon and this exe were built from the spec on disk).
#![allow(dead_code)]

use serde_json::Value;
use std::fs;
use std::path::Path;

/// Groups in file-name order, each without a `file` key, skipping files that are not valid groups.
/// Mirrors loadSpec(): readdirSync().filter(.json).sort(), then `{ group: string, commands: [] }`.
pub fn load_groups(dir: &Path) -> Vec<Value> {
    let mut files: Vec<String> = match fs::read_dir(dir) {
        Ok(rd) => rd.filter_map(|e| e.ok()?.file_name().into_string().ok()).filter(|f| f.ends_with(".json")).collect(),
        Err(_) => return Vec::new(),
    };
    files.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16())); // JS sort() compares UTF-16 units
    files.iter().filter_map(|f| parse_group(&fs::read(dir.join(f)).ok()?)).collect()
}

pub fn parse_group(bytes: &[u8]) -> Option<Value> {
    let mut g: Value = serde_json::from_slice(bytes).ok()?;
    let obj = g.as_object_mut()?;
    if !obj.get("group").is_some_and(Value::is_string) || !obj.get("commands").is_some_and(Value::is_array) {
        return None;
    }
    obj.shift_remove("file"); // `({ file, ...g }) => g` drops it
    Some(g)
}

/// First 12 hex chars of SHA-256 over `JSON.stringify(groups)`.
pub fn hash(groups: &[Value]) -> String {
    let canon = serde_json::to_string(groups).unwrap_or_default();
    crate::sha256::hex(canon.as_bytes())[..12].to_string()
}

pub fn commands(groups: &[Value]) -> impl Iterator<Item = &Value> {
    groups.iter().flat_map(|g| g["commands"].as_array().into_iter().flatten()).filter(|c| c["name"].is_string())
}

fn strs(v: &Value) -> impl Iterator<Item = &str> {
    v.as_array().into_iter().flatten().filter_map(Value::as_str)
}

pub fn value_flags(groups: &[Value]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for f in groups.iter().flat_map(|g| strs(&g["valueFlags"])) {
        if !out.iter().any(|x| x == f) {
            out.push(f.to_string());
        }
    }
    out
}

/// (alias, name) pairs.
pub fn aliases(groups: &[Value]) -> Vec<(String, String)> {
    commands(groups)
        .flat_map(|c| strs(&c["aliases"]).map(move |a| (a.to_string(), c["name"].as_str().unwrap_or("").to_string())))
        .collect()
}

/// Every command name and alias, in file order, without duplicates.
pub fn reserved(groups: &[Value]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for c in commands(groups) {
        for w in std::iter::once(c["name"].as_str().unwrap_or("")).chain(strs(&c["aliases"])) {
            if !out.iter().any(|x| x == w) {
                out.push(w.to_string());
            }
        }
    }
    out
}

pub fn local_commands(groups: &[Value]) -> Vec<String> {
    commands(groups).filter(|c| c["local"] == Value::Bool(true)).filter_map(|c| c["name"].as_str().map(String::from)).collect()
}

/// A help page built from usage and summary, used only when help.txt is missing.
pub fn help(groups: &[Value]) -> String {
    let mut out = String::from("surf: a persistent Chrome for agents. Logins survive between runs.\n");
    for g in groups {
        out += &format!("\n{}\n", g["group"].as_str().unwrap_or("").to_uppercase());
        for c in g["commands"].as_array().into_iter().flatten() {
            let usage = c["usage"].as_str().or(c["name"].as_str()).unwrap_or("");
            let summary = c["summary"].as_str().unwrap_or("");
            if usage.chars().count() < 34 {
                out += &format!("  {usage:<34} {summary}\n");
            } else {
                out += &format!("  {usage}\n  {:<34} {summary}\n", "");
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn group_validation_and_file_key() {
        assert!(parse_group(br#"{"commands":[]}"#).is_none());
        assert!(parse_group(br#"{"group":"x","commands":{}}"#).is_none());
        assert!(parse_group(b"not json").is_none());
        let g = parse_group(br#"{"file":"a.json","group":"x","commands":[]}"#).unwrap();
        assert_eq!(serde_json::to_string(&g).unwrap(), r#"{"group":"x","commands":[]}"#);
    }

    #[test]
    fn hash_matches_node() {
        // node -e 'console.log(require("crypto").createHash("sha256").update(JSON.stringify([{group:"g",valueFlags:["a"],commands:[{name:"x",aliases:["y"],local:true}]}])).digest("hex").slice(0,12))'
        let g = vec![json!({"group":"g","valueFlags":["a"],"commands":[{"name":"x","aliases":["y"],"local":true}]})];
        assert_eq!(hash(&g), &crate::sha256::hex(br#"[{"group":"g","valueFlags":["a"],"commands":[{"name":"x","aliases":["y"],"local":true}]}]"#)[..12]);
        assert_eq!(hash(&[]), &crate::sha256::hex(b"[]")[..12]);
        assert_eq!(value_flags(&g), vec!["a"]);
        assert_eq!(reserved(&g), vec!["x", "y"]);
        assert_eq!(aliases(&g), vec![("y".to_string(), "x".to_string())]);
        assert_eq!(local_commands(&g), vec!["x"]);
    }

    #[test]
    fn repo_spec_loads() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("spec");
        let groups = load_groups(&dir);
        if groups.is_empty() {
            return; // client/ copied without the repo
        }
        assert_eq!(hash(&groups), crate::gen::SPEC_HASH, "build.rs and runtime disagree");
        assert!(value_flags(&groups).iter().any(|f| f == "profile"));
    }
}
