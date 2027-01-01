# Remote mode design notes

Remote mode lets one person watch and drive surf's browser from a phone, and lets an agent hand a tab to that person when a site wants a human. This file records how the pieces fit and why.

<img src="phone-signin.png" width="195"> <img src="phone-dashboard.png" width="195"> <img src="phone-takeover.png" width="195"> <img src="phone-live-example.png" width="195">

## Pieces

| Piece | Where | Job |
|---|---|---|
| Site | Vercel project `surf-remote`, `site/`, deploys on every push to master that changes `site/` | Google sign-in, dashboard, live view page, pairing, push, takeover log |
| Database | Convex project `surf-remote` (team moxel), `site/convex/` | accounts, members, devices, pairings, takeovers, audit, push subscriptions |
| Connector | `src/remote/connector.js`, one per computer | heartbeat to the site, checks live tokens, relays the phone's socket to the right profile daemon |
| Tunnel | `src/remote/tunnel.js` | Tailscale Funnel on 8443, cloudflared quick tunnel as fallback |
| Live view | `src/remote/view.js`, inside each profile daemon | screencast frames, touch and keyboard input, tabs, takeovers |

The phone talks to the site over HTTPS for everything except the live picture. The live picture goes straight from the phone to the computer over the tunnel, so frames never pass through Vercel or Convex.

## Sign-in

Google sign-in runs through the Clerk development instance a5-mcp already uses, so no Google Cloud setting changed. After Clerk confirms a verified Google email, the site checks it against `SURF_ALLOWED_EMAILS`, revokes the Clerk session and sets its own cookie `__Host-surf`: HMAC-sealed, 365 days with sliding refresh on `GET /v1/me` (refreshed whenever older than 24 hours), `SameSite=Lax`, HTTP only, Secure. `SURF_ALLOWED_EMAILS=*` lets every Google account in, each with its own computers and sessions. Every request re-checks `SURF_ALLOWED_EMAILS`, and writes also require a matching Origin header.

## Keys

Everything derives from one master secret in Doppler (`SURF_REMOTE_MASTER`), so the database holds no keys.

- Device key: `HMAC(master, "surf/device/<id>/<version>")`. The computer gets it once, at pairing, and keeps it in `home/remote.json` (mode 0600).
- Api key: `HMAC(deviceKey, "surf/api")`. Signs every call from the computer to the site, with a two-minute clock window.
- Live key: `HMAC(deviceKey, "surf/live")`. Signs the 90-second live tokens the site gives the phone.
- Session key: `HMAC(master, "surf/session")`. Seals the browser cookie.

Removing a computer on the dashboard cuts it off at once, since the site stops signing tokens or accepting calls for it.

## Live tokens

The phone asks the site for a token for one computer and profile. The claims are the computer, profile, scope (`view` or `control`), the person's email, a one-time id and an expiry. The phone sends it in the WebSocket subprotocol, never in a URL, so it stays out of logs. The connector checks the signature, the expiry, the computer, the Origin (only the site's) and that the id was never used before. The open socket refreshes its token every 45 seconds and closes with 4401 if it stops.

Eight bad tokens from one address in ten minutes lock that address out for fifteen. The address comes from the last `X-Forwarded-For` entry, the one the tunnel added, so a caller cannot pick it.

## Pairing, reconnect, unpair, and autostart

`surf remote connect` asks the site for an eight-character code (no I, L, O, 0 or 1) and polls with a secret only it knows. The signed-in person types the code on the dashboard. The next poll hands the computer its id and device key, once, which are saved to `remote.json` (mode `0600`, plus current-user-only ACL via `icacls` on Windows). Codes last ten minutes. The site limits code requests per address and failed claims per account.

Later `surf remote connect` calls reuse `remote.json` with no new code (pass `--force` to pair anew). `surf remote status` shows pairing, online/tunnel, and autostart state. `surf remote unpair` stops the connector, disables autostart, revokes the device on the site (`POST /v1/device/unpair`), and deletes `remote.json`; the dashboard also has a Remove button (`POST /v1/devices/remove`).

The connector never exits on transient tunnel or site failures: if the tunnel is unavailable at boot (before Tailscale or Wi-Fi is up), drops mid-run, or the site is unreachable, it retries forever with capped exponential backoff (2 s up to 60 s) and only stops if the computer is explicitly revoked (HTTP 401 removed/unknown).

`surf remote autostart on` / `off` manages a per-user, no-admin logon entry:
- Windows: `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\surf-remote.vbs` (hidden via `wscript`, no console window).
- macOS: `~/Library/LaunchAgents/com.surf.remote.plist`.
- Linux: `~/.config/autostart/surf-remote.desktop`.

## Takeovers

`surf handoff "msg"` in a profile with a running connector opens a takeover instead of the desktop window. The daemon emits `takeover-start`. The connector posts it to the site, which logs it and sends a web push to every subscribed device. The push opens the live view on that tab with a Hand back button. Hand back emits `takeover-end` with who pressed it. The waiting `surf handoff` prints `done: handed back by <email> after Ns`, and the site closes the log row with the reason and the person. If the computer goes quiet, the next heartbeat closes stale open rows.

## Guard

While a connector runs, the profile's Chrome cannot load the surf site or the tunnel address. An agent driving that Chrome can therefore never mint itself a live token or open its own live view.

## Later: teams and plans

Rows hang off an account, and members join accounts with a role. Today the allow list holds one email and each account has one owner. Plans live in `PLANS` in `site/convex/surf.ts`. The personal plan includes takeover, live and push, and a paid tier would gate takeovers there. No billing exists.

## Tests

- `node test/remote/run.js` runs a real daemon and Chrome against a fake signed site. It covers every refusal, token expiry and refresh, replay, lockout, input mapping and handback. 19 checks.
- `doppler run -p html-2 -c prd_surf-remote -- node test/remote/e2e.mjs` runs the real flow against the deployed site through the public Funnel address, from a 390x844 touch browser. It pairs, gets a push, takes over, types, scrolls, pinches, hands back, stops, and probes the tunnel from outside. 25 checks. The last run is in `e2e-results.json`.

## Saved sessions

`site/lib/sessions.js` keeps one encrypted row per account and profile in Supabase (`SESSIONS_SUPABASE_URL`, `SESSIONS_SUPABASE_KEY`). Computers use the signed routes `device/account`, `device/sessions`, `device/session/get` and `device/session/put`; the account always comes from the device key. The key that decrypts an account's rows derives from `SURF_REMOTE_MASTER` and is handed to that account's computers, so whoever holds the master secret and the database can read the sessions. A save names the revision it was built on and is refused when another computer saved first. The merge is in `src/merge.js`, the client in `src/account.js`, tests in `test/account/`.
