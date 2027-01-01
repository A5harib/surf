#!/usr/bin/env bash
# Copy the surf site's secrets from Doppler (html-2/prd_surf-remote) into the linked Vercel project's production env.
# Values go through a pipe, never through the terminal. Run "vercel link" in the repo root first.
#   bash scripts/site-env.sh [NAME ...]
#   SITE_URL=https://surf-remote-beta.vercel.app bash scripts/site-env.sh    a test copy, open to every Google account
set -euo pipefail
cd "$(dirname "$0")/.."
P=html-2 C=prd_surf-remote
names=("$@")
if [ ${#names[@]} -eq 0 ]; then
  mapfile -t names < <(doppler secrets -p $P -c $C --only-names --json | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(Object.keys(JSON.parse(d)).filter(k=>!k.startsWith("DOPPLER_")).join("\n")))')
fi
value() {
  if [ -n "${SITE_URL:-}" ] && [ "$1" = SURF_PUBLIC_URL ]; then printf '%s' "$SITE_URL"
  elif [ -n "${SITE_URL:-}" ] && [ "$1" = SURF_ALLOWED_EMAILS ]; then printf '*'
  else doppler secrets get "$1" -p $P -c $C --plain | tr -d '\n'; fi
}
one() {
  vercel env rm "$1" production --yes >/dev/null 2>&1 || true
  value "$1" | vercel env add "$1" production >/dev/null 2>&1 && echo "synced $1" || echo "FAILED $1"
}
for n in "${names[@]}"; do one "$n" & [ "$(jobs -rp | wc -l)" -ge 4 ] && wait -n || true; done
wait
