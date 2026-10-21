#!/usr/bin/env sh
# Builds the native client and drops it next to bin/surf.js.
set -e
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$PATH"
(cd client && cargo build --release)
if [ -f client/target/release/surf.exe ]; then
  cp client/target/release/surf.exe bin/surf.exe
  echo "built bin/surf.exe"
else
  cp client/target/release/surf bin/surf
  echo "built bin/surf"
fi
