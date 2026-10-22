#!/usr/bin/env sh
# Builds the native client and drops it next to bin/surf.js.
# Also refreshes the copy in ~/.local/bin if install.js put one there, so `surf` never runs a stale build.
set -e
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$PATH"
(cd client && cargo build --release)
if [ -f client/target/release/surf.exe ]; then
  cp client/target/release/surf.exe bin/surf.exe
  [ -f "$HOME/.local/bin/surf.exe" ] && cp bin/surf.exe "$HOME/.local/bin/surf.exe"
  echo "built bin/surf.exe"
else
  cp client/target/release/surf bin/surf
  echo "built bin/surf"
fi
