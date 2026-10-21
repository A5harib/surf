#!/usr/bin/env bash
# Runs each case with the Node client and the Rust client and diffs stdout, stderr and exit code.
# Usage: client/compare.sh   (builds nothing; run scripts/build-client.sh first)
cd "$(dirname "$0")/.."
export SURF_HOME="${SURF_HOME:-$TEMP/surf-rust}"
NODE_CLI="node bin/surf.js"
RUST_CLI="bin/surf.exe"
[ -f "$RUST_CLI" ] || RUST_CLI="bin/surf"
OUT="$(mktemp -d)"
pass=0; fail=0

# Strip the only non-deterministic field.
norm() { sed -E 's/"ms":[0-9]+/"ms":N/g' "$1" > "$1.n"; }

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
case_ "help"                "\$S help"
case_ "no args"             "\$S"
case_ "--help"              "\$S open --help"
case_ "session flag"        "\$S --session other open example.com; \$S --session other url; \$S --session other stop; sleep 2; \$S --session other stop"
case_ "session env"         "SURF_SESSION=envs \$S open example.com; SURF_SESSION=envs \$S stop; sleep 2; SURF_SESSION=envs \$S stop"
case_ "session bare flag"   "\$S url --session"
case_ "stop twice"          "\$S stop; sleep 2; \$S stop" "\$S url"
if [ ! -f src/agents.js ]; then case_ "missing agents.js" "\$S do hi; \$S setup"; fi
if [ ! -f src/mcp.js ]; then case_ "missing mcp.js" "\$S mcp"; fi

NODE_CLI_STOP="$NODE_CLI stop"; $NODE_CLI_STOP >/dev/null 2>&1
printf '\n%d passed, %d failed\n' "$pass" "$fail"
rm -rf "$OUT"
[ "$fail" -eq 0 ]
