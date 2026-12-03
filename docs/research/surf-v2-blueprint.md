# Surf v2 Master Blueprint: Problems, Solutions, and Multi-Agent Build Plan

Compiled from a two-round architecture debate between Gemini 4 Neon and Claude Opus 5.5, grounded in 2,544 audited `surf` calls across 130 T3 Code threads, live codebase inspection, and local latency measurements on Windows.

---

## 1. Compiled Problems (Full Audit)

### A. Git, Secrets, and Single-Person Lock-In
1. **947 of 1,127 tracked files in git are Chrome profile data** (`.git` is 226 MB). `.gitignore` un-ignores `home/profiles/a5harib/`, which leaks `viewer/` (778 files), `downloads/`, `daemon.json.stale` (containing a live-format daemon token), `Login Data`, `Network/Cookies`, and `Local State` into git history.
2. **Git sync doesn't even transfer logins across machines.** On Windows, `Local State` wraps the cookie key with DPAPI for one Windows user. Cloning on another PC gives unreadable cookies while causing constant `Cookies: Permission denied` git failures whenever Chrome is open.
3. **Hardcoded personal assumptions in code and docs.** `a5harib` and personal sync scripts appear in `.gitignore`, `SKILL.md`, `src/help.txt`, `src/agents.js:193`, and `src/extensions.js:131`.
4. **State lives inside the repo (`<repo>/home`).** Installing `surf` globally (`npm i -g`) would store logins inside `node_modules` and wipe them on uninstall.
5. **Single global default profile (`home/current`).** Two projects on one machine overwrite each other's default, forcing agents to type `--profile a5harib` 4,665 times.

### B. Reliability, Hangs, and Multi-Agent Collisions
6. **Commands can hang forever and lock out every other agent.** 462 calls were wrapped in `timeout`. In `src/multi.js`, `lane.running` only decrements in `finally`: one hung `eval` on x.com locked the profile for 3 hours and caused `show` and `stop` to be refused for every other agent until the daemon was killed manually.
7. **No client-side read deadline.** `client/src/main.rs` (`exchange()`) has no socket read timeout, so a wedged daemon or recycled port hangs `surf.exe` indefinitely.
8. **No shared domain rate-limit or cooldown ledger.** Parallel agents (`SURF_AGENT`) hammer Instagram, Indeed, and X at the same time and walk straight into the same rate-limit or CAPTCHA wall one after another.
9. **Agent tab ownership disappears on daemon restart.** `OWNER` in `src/multi.js` is an in-memory `WeakMap`; after a restart, restored tabs fall back to the shared unnamed lane.
10. **No daemon version handshake.** `/health` only returns `ok`. After `git pull`, an old daemon keeps running stale code silently, and `bin/surf.exe` can drift from `client/src/main.rs`.
11. **Half-dead Playwright connections linger.** `daemon.js` catches `uncaughtException` and keeps running forever even if CDP is broken.
12. **Stale global wall blocking.** Today a wall/handoff blocks more than just the agent that hit it.

### C. Agent Ergonomics and Wasted Time
13. **82 minutes burned on blind waits.** 890 calls used `surf wait <ms>` (plus 309 shell `sleep`s) because `click` and `fill` don't wait for the change they trigger.
14. **Raw `eval` used 770 times (3rd most-used command)** for missing primitives: authenticated API fetches (crashing with `Unexpected token '<'` on HTML login/rate-limit pages), scrolling before `screenshot --full` so lazy images load, hiding Next.js dev overlays (`nextjs-portal`), scraping lists (`querySelectorAll(...).map(...)`), and yes/no checks.
15. **Snapshots are too noisy.** 553 `snap` calls piped into `head`, `sed`, or `grep`, and `snap main` failed on pages without `<main>`.
16. **Hard to debug failures without opening a browser.** When a command fails or times out, the agent only sees a 1-line error and often has to guess or ask the user to open Chrome.

### D. Zero-Browser-Window ("Do Everything Through Chat") Gaps
17. **Too many reasons to open OS Chrome windows.** Users still have to run `surf show` or juggle popup Chrome `--app` windows for expired logins, 2FA/OTP codes, QR logins, visual confirmation before submits/posts, and CAPTCHAs.
18. **No desktop notification or inline preview handoff.** When a handoff waits on the user, nothing alerts them, and `liveview.js` spawns a separate OS Chrome window instead of surfacing its URL directly inside T3 Code's preview pane or chat.
19. **No safe secret injection or chat-based approval gates.** Agents have no `--secret-file` path to type credentials without exposing them in chat logs, and no built-in confirmation gate before irreversible submits, posts, or purchases.

### E. Rust, Shell, and Maintenance Bottlenecks
20. **2-second latency bug on Windows.** Measured live: `surf status` with no daemon takes **2,018 to 2,065 ms** every single call because stale `daemon.json` tries TCP `connect_timeout(2s)` against a dead loopback port. `stop`, `done`, and every first command after a crash pay the same 2s tax.
21. **Local commands still spawn Node (~400 ms).** `surf profile list` takes ~400 ms, and `surf mcp` keeps an extra resident Node process alive per MCP client.
22. **Three hand-synced entry points.** `VALUE_FLAGS`, profile resolution, help text, and MCP tool definitions are duplicated across `src/client.js`, `client/src/main.rs`, `src/mcp.js`, and `src/help.txt` (with `profiles.js` scraping `help.txt` via regex).
23. **Windows shell bugs.**
    - PowerShell 5.1 strips inner quotes from args passed to native exes (`surf eval 'document.querySelector("a")'` arrives broken as `querySelector(a)`).
    - Git Bash (MSYS) rewrites non-path args like `--path /` into `C:/Program Files/Git/`, and `/c/...` path edge cases break screenshot writes.
    - `run_local()` in both `main.rs` and `bin/surf.js` finds the subcommand by first occurrence in argv (`surf --profile mcp mcp` parses wrong).
24. **Monolithic `src/commands.js` (1,964 lines).** Makes parallel multi-agent development on `surf` collision-prone.

---

## 2. Agreed Solutions & Architecture

### Pillar 1: Clean Multi-User Repo, State Isolation, and Profile Auth
- **Move default state out of the repo** to OS user data dir (`%LOCALAPPDATA%\surf` on Windows, `~/.surf` on macOS/Linux; `SURF_HOME` still overrides). Add `surf migrate` to safely move existing local profiles once daemons stop.
- **Scrub personal data from the repo.** Untrack all 947 files under `home/`, ignore `home/` completely, and remove hardcoded `a5harib` / `.sync.sh` references from code, help, and `SKILL.md`.
- **Per-project defaults via `.surf` file.** Walk upward from cwd for `.surf` (e.g., `profile=hilcrest`), overriding global `current` so parallel projects never fight over defaults or spam `--profile`.
- **Per-profile `profile.json` + Scoped Agent Capabilities (Multi-User & Guardrails):**
  - Every profile gets a `profile.json` holding metadata (`owner`, `sites`, `pacing`, `policy`).
  - Every command in the spec is tagged with a capability: `read`, `act`, `submit`, `eval`, `cookies`, `net`, `upload` (`eval` implies all page-origin capabilities).
  - Agents can be given **scoped tokens** tied to a profile and capability set (e.g., an agent on `hilcrest` cannot touch `a5harib`, cannot run `cookies` or `eval` unless allowed).
  - Domain allowlists/denylists enforced on **top-level document requests** via `context.route` in `net.js` (covering clicks and redirects, not just `open`).
  - `upload` path allowlist to stop prompt-injected pages from asking an agent to upload sensitive files like `~/.ssh/id_rsa`.
  - *Honest security boundary:* Local scoped tokens protect against agent mistakes and prompt injection, not a hostile process running as the same OS user.

### Pillar 2: Zero-Browser-Window ("Do Everything Through Chat")
- **Inline Handoff URL (`SURF_VIEWER=url` default in agent/non-TTY sessions):** `surf handoff` streams the existing `liveview.js` URL directly to chat (for T3 Code's preview pane or a single click) + fires a desktop notification + emits an SSE event, instead of popping up OS Chrome windows. Only the agent that hit the wall waits.
- **Refuse self-navigation:** The daemon blocks its own Chrome from loading its own liveview or approval origin (so a rogue agent cannot click "Approve" on itself).
- **Two-level Chat Approval Gates:**
  - `confirm`: lightweight 1-time token round-trip with a cropped screenshot + form values + URL in chat (catches honest agent mistakes).
  - `human`: out-of-band approval the agent cannot forge (via T3 `request_secret`, pending-request card, or OS notification click) for destructive actions (`submit`, `post`, `pay`, `delete`) configured in `profile.json`.
- **Chat-Native Auth & Session Health (`surf auth`):**
  - `surf auth status`: zero network traffic by default. Reads cookie expiry via local CDP `Storage.getCookies` when the daemon is running (~3 ms), reads SQLite read-only (`?immutable=1`) in Rust when stopped (<2 ms), or reports `unknown (profile in use)` when plain Chrome holds the lock. `--verify` runs a live probe per site from `sites.js`.
  - `surf fill <target> --secret-file <path>`: consumes files from T3's `request_secret` without ever printing credentials into chat or shell history.
  - **QR Code Login in Chat:** Detects QR `<canvas>`/`<img>` elements and captures a tight `clip` screenshot via CDP straight to chat so you scan with your phone and never open Chrome.
  - **Chat Login Wizard (`surf auth login <site>` / `surf auth restore`):** Walks sites in `profile.json` on a new machine using Chrome saved passwords -> FedCM picker in chat -> `--secret-file` -> chat/Gmail-tab OTP -> QR crop -> inline liveview URL only as last resort.
- **Automatic Failure Bundles:** Every error or deadline automatically writes a small bundle (screenshot + URL + last 20 console/network errors + wall verdict) and prints its path in the error message, eliminating "open the window to see why it failed."

### Pillar 3: Bulletproof Daemon & Multi-Agent Coordination
- **Per-Command Hard Deadlines + Auto-Unlock:** Every command (default 30 s for `eval`, overridable via `--timeout`) races against a deadline. On timeout: call `Runtime.terminateExecution`, close the poisoned tab if still wedged, decrement `lane.running` cleanly, write a failure bundle, and return an actionable error. Adds `surf agents` and `surf kill-agent <id>`.
- **Shared Domain Pacing & Cooldown Ledger (`src/ledger.js`):** Tracks mutating actions (`submit`, `post`, `fetch POST`) per profile + domain using rules in `profile.json`. When `captcha.js` or `fetch` detects a wall/429, it sets a shared cooldown so sibling agents immediately receive `refused: instagram.com cooling down 4m (wall seen by agent ig-3)` instead of burning the account.
- **Daemon Event Stream (`GET /events` via SSE):** Single pub/sub bus for walls, cooldowns, handoff-ready URLs, hung/killed agents, and expired logins. Drives notifications, `surf agents`, and T3 chat surfacing.
- **Persist Agent Tab Ownership & Self-Healing Chrome:** Persist tab-to-agent ownership alongside `chrome.json` across restarts, add `{version, spec_hash}` to `/health` (auto-restarting idle stale daemons), and auto-relaunch Chrome after N consecutive uncaught exceptions.
- **Scripted Deterministic Runs (`surf run file.surf --var k=v`):** Replaces fragile macro recording with clean, agent-authored `.surf` scripts supporting `--var` substitution and `expect` assertions that fail loudly on selector drift.
- **Core Ergonomics Fixes (from the 2,544-call audit):**
  - `surf fetch <url> [--json] [--header k=v]` inside the tab with cookies + detected CSRF/app-id headers, returning clear diagnostics (`got HTML (login page?) status 200`) instead of JSON parse crashes.
  - Smarter action waits: `click` and `fill` wait for the navigation/DOM change they trigger and report what changed, plus `wait --change`.
  - `screenshot --full` auto-scrolls to trigger lazy loading, supports `--hide <selector>`, and hides `nextjs-portal` by default on localhost.
  - Filtered reads: `snap --grep <text>`, `snap --within <target>` (graceful fallback to `body`), `surf list <selector> [--attr href,src]`, and `surf has <text|target>` (exit 0/1).

### Pillar 4: Rust Speed, Efficiency, and Single-Spec Architecture
- **Modular `spec/*.json` + Compile-Time Codegen:** Split command definitions into `spec/*.json` (one file per group so parallel agents never conflict). `client/build.rs` merges them at compile time to generate Rust `VALUE_FLAGS`, help text, MCP tool schemas, and reserved profile names; JS reads the same spec at runtime. Zero drift forever.
- **Named Pipes (Windows) / Unix Domain Sockets (macOS/Linux) IPC:** Replaces `127.0.0.1` TCP `Connection: close`. Kills the **2,000 ms stale-port Windows hang** (missing pipe fails in <1 ms), removes port files, and enforces OS-user-scoped pipe ACLs. Also adds a fast PID liveness check before connecting.
- **Port Hot Local Commands to Rust (`surf.exe`):** Move `status`, `profile`, `doctor`, offline `auth status` (read-only SQLite), and `mcp` (231-line stdio proxy) directly into Rust. Drops `profile list` from ~400 ms to <5 ms and eliminates a resident Node process per MCP client. (`setup` and `do` stay in Node since they rarely run.)
- **Rust Client Hardening:**
  - Read deadline on `/run` (`--timeout` + grace) with `surf stop --force` hint.
  - Accept `-` (stdin) and `--file` for `eval`, `js`, and `batch` to bypass PowerShell 5.1 quote stripping.
  - MSYS/Git Bash reverse-mapping for non-path flags (`--path /` mangled to `C:/Program Files/Git/`) plus clean path normalization.
  - Fix `run_local()` subcommand indexing bug.
- **Phase 3 (Optional, High-Leverage Rust Upgrade): Thin Rust Supervisor + Node Worker**
  - *Why NOT a full Rust direct-CDP daemon in Phase 1-2:* Per-command latency is Chrome + network, not Node's event loop (<1 ms). Rebuilding Playwright's OOPIF frame tracking, role/text locator engine, 505-line `net.js` Fetch layer, downloads, file choosers, keyboard tables, and `rebrowser` stealth patches is 4,000-6,000 lines (3-5 weeks) for only ~10% RAM savings (~100 MB vs 1.3 GB Chrome).
  - *What we DO instead:* Keep a half-day Node SEA single-executable spike for zero-Node installs, and in Phase 3 put a **thin Rust supervisor** in front of Chrome that owns IPC, policy, `/events`, and `liveview`. Node runs as a disposable CDP worker: if Playwright ever wedges, Rust kills and respawns the worker in ~0.7 s while Chrome, all tabs, and all logins survive untouched.

### What We Intentionally Cut (and Why)
- **Network-exposed Hub / Team Server (v2):** Putting `eval` on logged-in Gmail/IG/Meta Ads over a network turns any leaked token into full account takeover. Use `ssh` / T3 linked environments now; defer opt-in read-only `surf serve --bind` to Phase 3.
- **Binary Cookie Sync Vault:** Google DBSC and Meta anti-fraud flag cookies moved across machines. `profile.json` + `surf auth restore` through chat is cleaner and safer.
- **Rust Image Processing Crate:** Chrome's CDP `Page.captureScreenshot` already handles JPEG/WebP, quality, `clip`, and `clip.scale` (including QR cropping) natively inside the compositor with zero IPC pixel bloat.
- **Auto Macro Recorder:** Selectors on Meta Ads/IG drift weekly. Agent-authored `surf run file.surf --var` with `expect` assertions beats brittle recording.

---

## 3. Multi-Agent Build Plan (No Worktrees, Disjoint Files on `master`)

All lanes run on `master` in the main workspace, each owning strictly disjoint files and its own test file so agents never collide.

### Decisions Needed From User Before Phase 0
1. **Confirm untracking `home/profiles/a5harib/`:** `SKILL.md` currently treats committing `a5harib` as intentional. Confirm you want it moved to `%LOCALAPPDATA%\surf` and removed from git tracking.
2. **Git history rewrite (`git filter-repo` + force-push):** Untracking removes profile data from HEAD, but `Login Data`, `Network/Cookies`, and `Local State` remain in git history (226 MB `.git`). Approve if you want history scrubbed and force-pushed.
3. **Repo exposure check:** If this GitHub repo was ever public, sign out active sessions from those committed cookies.

### Phase 0: Secrets Scrub & State Relocation (1 Agent, Serial)
- `git rm --cached` all 947 files under `home/`, update `.gitignore` to ignore `home/` completely.
- Move default `SURF_HOME` to `%LOCALAPPDATA%\surf` / `~/.surf` (`src/paths.js`, `client/src/main.rs`), add `surf migrate`.
- Strip personal `a5harib` and `.sync.sh` references from `SKILL.md`, `src/help.txt`, `src/agents.js`, `src/extensions.js`.
- Add `.surf` project-directory default profile resolution.

### Phase 1a: Create Parallel Seams (1 Agent, Serial)
- Split `src/commands.js` (1,964 lines) mechanically into `src/commands/*.js` (command table + one file per domain) with zero behavior change and all existing tests green.
- Create `spec/*.json` (one spec file per command group) with capability tags.

### Phase 1b: Core Reliability, Rust Client, Auth Policy & Ergonomics (6 Parallel Agents)
| Lane | Disjoint Files Owned | Deliverables |
|---|---|---|
| **R (Rust Client)** | `client/**`, `scripts/build-client.sh` | `build.rs` codegen from `spec/*.json`, named pipe/UDS client, PID fast path (fixes 2s Windows hang), `/run` read deadline, MSYS + PowerShell stdin/`--file` fixes, native Rust `status`/`profile`/`doctor`/`mcp`/offline `auth status` |
| **D (Daemon Core)** | `src/daemon.js`, `src/multi.js`, `src/ipc.js`, `src/events.js` | Named pipe/UDS listener, per-command deadlines + `Runtime.terminateExecution` + auto-unlock, `surf agents` / `kill-agent`, `/health` version + `spec_hash` handshake, `/events` SSE bus, persisted agent tab ownership, uncaught-exception auto-relaunch |
| **P (Policy & Profiles)** | `src/policy.js`, `src/profiles.js`, `spec/policy.json` | `profile.json` schema, capability enforcement (`policy.check()`), domain allow/deny via `context.route`, scoped agent tokens, `upload` path allowlist |
| **L (Ledger & Fetch)** | `src/ledger.js`, `src/captcha.js`, `src/net.js`, `src/commands/fetch.js`, `spec/fetch.json` | Shared per-domain pacing + wall/429 cooldown ledger across agents, `surf fetch` with tab cookies + CSRF/app-id headers + HTML wall diagnostics |
| **E (Ergonomics & Reads)** | `src/snapshot.js`, `src/reads.js`, `src/fastact.js`, `src/commands/reads.js`, `src/commands/shot.js`, `src/commands/wait.js`, `spec/reads.json` | Smarter `click`/`fill` waits + `wait --change`, `screenshot --full` lazy-scroll + `--hide` (auto-hide `nextjs-portal` on localhost), `snap --grep`/`--within`, `surf list`, `surf has` |
| **A (Auth & Scripts)** | `src/commands/auth.js`, `src/sites.js`, `src/script.js`, `src/commands/run.js`, `spec/auth.json`, `spec/run.json` | `surf auth status` (CDP `Storage.getCookies` when running, locked state), `--verify`, `surf run file.surf --var` with `expect` lines |

### Phase 2: Zero-Browser-Window Chat UX & Packaging (5 Parallel Agents)
| Lane | Disjoint Files Owned | Deliverables |
|---|---|---|
| **V (Inline Liveview)** | `src/liveview.js`, `src/commands/handoff.js` | `SURF_VIEWER=url` default in non-TTY/agent envs, SSE handoff-ready event + desktop notification, single-agent wall waiting, block self-navigation to liveview/approval origin |
| **G (Approval Gates)** | `src/approve.js`, `src/commands/gate.js`, `spec/gate.json` | Two-level gates (`confirm` token + out-of-band `human` approval) with cropped visual preview cards |
| **W (Chat Login Wizard)** | `src/commands/login.js`, `src/fedcm.js` | `surf auth login` / `surf auth restore`, `fill --secret-file`, QR code auto-crop via CDP `clip`, FedCM/OTP chat flow |
| **B (Failure Bundles)** | `src/bundle.js` | Automatic error/deadline bundle writer (screenshot + URL + last 20 console/network errors + wall verdict) linked in every failure output |
| **X (Packaging Spike)** | `scripts/sea/**` | Half-day Node SEA single-file daemon spike (zero-Node install story) |

### Phase 3: Optional Supervisor & Opt-In Remote (After Phase 2 Benchmarks)
- Thin Rust supervisor owning Chrome, IPC, policy, `/events`, and `liveview` with a disposable Node CDP worker (~0.7 s recovery on Playwright wedge without losing Chrome tabs/logins).
- Opt-in `surf serve --bind <tailscale-ip>` with read-only defaults and explicit per-profile capability grants.
