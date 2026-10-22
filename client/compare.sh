#!/usr/bin/env bash
# Runs each case with the Node client and the Rust client and diffs stdout, stderr and exit code.
# Usage: client/compare.sh   (builds nothing; run scripts/build-client.sh first)
cd "$(dirname "$0")/.."
export SURF_HOME="${SURF_HOME:-$TEMP/surf-rust}"
export SURF_OFFSCREEN=1 # headed Chrome opens off-screen so tests never flash a window
NODE_CLI="node bin/surf.js"
RUST_CLI="bin/surf.exe"
[ -f "$RUST_CLI" ] || RUST_CLI="bin/surf"
OUT="$(mktemp -d)"
pass=0; fail=0

# Daemon shutdown takes a few seconds (closing Chrome). Wait for its state file to vanish.
settle() { local f="$SURF_HOME/${1:+profiles/$1/}daemon.json" i; for i in $(seq 1 100); do [ -f "$f" ] || break; sleep 0.2; done; sleep 3; }

# Strip the only non-deterministic field.
norm() { sed -E 's/"ms":[0-9]+/"ms":N/g; s/daemon pid: [0-9]+/daemon pid: N/; s/chrome pid: [0-9]+, up [0-9]+s/chrome pid: N, up Ns/' "$1" > "$1.n"; }

# run_one <label> <script>: $S is the client under test.
run_one() {
  local label=$1 script=$2 setup=$3
  [ -n "$setup" ] && eval "S='$NODE_CLI'; $setup" >/dev/null 2>&1
  S="$4"; eval "$script" >"$OUT/$label.out" 2>"$OUT/$label.err"; echo $? >"$OUT/$label.code"
}

case_() {
  local name=$1 script=$2 setup=${3:-}
  run_one rust "$script" "$setup" "$RUST_CLI"
  run_one node "$script" "$setup" "$NODE_CLI"
  local bad=""
  for f in out err code; do norm "$OUT/rust.$f"; norm "$OUT/node.$f"; cmp -s "$OUT/rust.$f.n" "$OUT/node.$f.n" || bad="$bad $f"; done
  if [ -z "$bad" ]; then pass=$((pass+1)); printf 'PASS  %s\n' "$name"
  else
    fail=$((fail+1)); printf 'FAIL  %s (differs:%s)\n' "$name" "$bad"
    for f in out err code; do diff <(cat "$OUT/node.$f.n") <(cat "$OUT/rust.$f.n") | head -8; done
  fi
}

OPEN='$S open example.com'
case_ "open"                "$OPEN"
case_ "snap"                "$OPEN >/dev/null; \$S snap"
case_ "snap --json"         "$OPEN >/dev/null; \$S snap --json"
case_ "url"                 "$OPEN >/dev/null; \$S url"
case_ "click @e1"           "$OPEN >/dev/null; \$S snap >/dev/null; \$S click @e1"
case_ "batch ;;"            "\$S batch \"open example.com ;; snap\""
case_ "batch quotes+comment" "\$S batch 'open example.com
# a comment
eval \"document.title\" ;; eval '1+1'
bogus'"
case_ "batch --continue"    "\$S batch --continue 'bogus ;; url ;; bogus2'"
case_ "batch stdin --json"  "printf 'open example.com\nurl\n' | \$S batch --json"
case_ "batch empty --json"  "\$S batch '# nothing' --json"
case_ "eval title"          "$OPEN >/dev/null; \$S eval \"document.title\""
case_ "eval object --json"  "$OPEN >/dev/null; \$S eval \"({b:1,a:[1,2.5,{}],c:null})\" --json"
case_ "eval object"         "$OPEN >/dev/null; \$S eval \"({b:1,a:[1,2.5,{}],c:null})\""
case_ "eval unicode"        "$OPEN >/dev/null; \$S eval \"document.body.innerText\""
case_ "unknown command"     "\$S bogus"
case_ "flags =, --"         "$OPEN >/dev/null; \$S url --timeout=5000 -- --weird"
case_ "batch labels"        "\$S batch 'open example.com ;; snap ;; eval \"document.title\" ;; eval \"\\\"a very long argument that goes past forty characters easily\\\"\" ;; eval \"({a:1})\"'"
case_ "batch labels error"  "\$S batch 'open example.com ;; bogus thing ;; url'"
case_ "batch single"        "\$S batch 'url'"
case_ "value flag then flag" "$OPEN >/dev/null; \$S wait --load --timeout 5; \$S wait --load --timeout 5 --json"
case_ "negative positional" "$OPEN >/dev/null; \$S scroll down -500; \$S scroll down -500 --json"
case_ "value flag at end"   "$OPEN >/dev/null; \$S snap --filter; \$S snap --filter --json"
case_ "profile flag"        "\$S --profile pf open example.com; \$S --profile pf url; \$S --profile pf status; \$S --profile pf stop; settle pf; \$S --profile pf stop; settle pf"
case_ "profile env"         "SURF_PROFILE=pe \$S open example.com; SURF_PROFILE=pe \$S status; SURF_PROFILE=pe \$S stop; settle pe; SURF_PROFILE=pe \$S stop; settle pe"
case_ "profile flag beats env" "SURF_PROFILE=zzz \$S --profile pf2 open example.com; \$S --profile pf2 stop; settle pf2; SURF_SESSION=ss \$S --profile=pf2 stop"
case_ "current file"        "\$S open example.com; \$S status; \$S stop; settle pc; rm -f \"\$SURF_HOME/current\"" "printf '  pc  \n' > \"\$SURF_HOME/current\""
case_ "current file bad"    "\$S url; \$S status; rm -f \"\$SURF_HOME/current\"" "printf '../evil' > \"\$SURF_HOME/current\""
case_ "bad name ../x"       "\$S --profile ../x url; \$S --profile=a/b url; SURF_PROFILE=-x \$S url; \$S --profile \$(printf 'a%.0s' \$(seq 41)) url"
case_ "bare --profile"      "\$S url --profile; \$S --profile; \$S help --profile"
case_ "empty --profile="    "\$S --profile= status"
case_ "profile list"        "\$S profile; \$S profiles; \$S profile path; \$S profile path pf; \$S --profile pf profile path"
case_ "status not running"  "\$S status; \$S --profile nosuch status; SURF_PROFILE=nosuch2 \$S status" "\$S stop; settle"
case_ "bare surf = show"    "\$S; \$S stop; settle" "\$S stop; settle"
case_ "flags only = show"   "\$S --profile bareflag; \$S --profile bareflag stop; settle bareflag"
case_ "profile shortcut"    "\$S shortcut; \$S --profile shortcut status; \$S --profile shortcut stop; settle shortcut" "mkdir -p \"\$SURF_HOME/profiles/shortcut\""
case_ "shortcut default"    "\$S default; \$S stop; settle" "\$S stop; settle"
case_ "shortcut + flag"     "\$S shortcut --json; \$S --profile shortcut stop; settle shortcut"
case_ "shortcut no dir"     "\$S nodirword; \$S nodirword --json"
case_ "shortcut two words"  "\$S shortcut url"
case_ "hint"                "\$S bogus; \$S bogus-1.x; \$S bogus arg; \$S 'not a name'; \$S batch 'bogus'; \$S batch 'bogus ;; url'; \$S bogus --json"
case_ "help"                "\$S help"
case_ "--help"              "\$S open --help"
case_ "session flag"        "\$S --session other open example.com; \$S --session other url; \$S --session other stop; settle other; \$S --session other stop; settle other"
case_ "session env"         "SURF_SESSION=envs \$S open example.com; SURF_SESSION=envs \$S stop; settle envs; SURF_SESSION=envs \$S stop; settle envs"
case_ "session bare flag"   "\$S url --session"
case_ "status stopped"      "\$S status; \$S --session nosuch status" "\$S stop; true; settle"
case_ "status running"      "$OPEN >/dev/null; \$S status"
case_ "agent flag and env"  "\$S --agent cmpa open example.com; \$S --agent=cmpa tabs; SURF_AGENT=cmpa \$S url; SURF_AGENT=cmpb \$S tabs; \$S --agent cmpa tabs --all --json"
case_ "bad agent"           "\$S --agent 'a b' url; \$S url --agent; SURF_AGENT=../x \$S url; \$S --agent= url"
case_ "stop twice"         "\$S stop; settle; \$S stop; settle" "\$S url"
if [ ! -f src/agents.js ]; then case_ "missing agents.js" "\$S do hi; \$S setup"; fi
if [ ! -f src/mcp.js ]; then case_ "missing mcp.js" "\$S mcp"; fi

NODE_CLI_STOP="$NODE_CLI stop"; $NODE_CLI_STOP >/dev/null 2>&1
printf '\n%d passed, %d failed\n' "$pass" "$fail"
rm -rf "$OUT"
[ "$fail" -eq 0 ]
