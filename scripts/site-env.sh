#!/usr/bin/env bash
# Copy the surf site's secrets from Doppler (html-2/prd_surf-remote) into the Vercel project's production env.
# Values go through a pipe, never through the terminal. Usage: bash scripts/site-env.sh [NAME ...]
set -euo pipefail
cd "$(dirname "$0")/../site"
P=html-2 C=prd_surf-remote
names=("$@")
if [ ${#names[@]} -eq 0 ]; then
  mapfile -t names < <(doppler secrets -p $P -c $C --only-names --json | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(Object.keys(JSON.parse(d)).filter(k=>!k.startsWith("DOPPLER_")).join("\n")))')
fi
for n in "${names[@]}"; do
  vercel env rm "$n" production --yes >/dev/null 2>&1 || true
  doppler secrets get "$n" -p $P -c $C --plain | tr -d '\n' | vercel env add "$n" production >/dev/null 2>&1 && echo "synced $n" || echo "FAILED $n"
done
