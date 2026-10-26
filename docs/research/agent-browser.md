# agent-browser (Vercel) compared with surf

Researched 2026-10-26. Two sources:

- The installed binary, v0.29.1 (`agent-browser-win32-x64.exe`, sha256 `3224274f...e3f16f`, 11.9 MB). Static facts come from REA (`rea inspect-rust-binary`, Evidence `ev_5f314bf1...0f20`; no cargo-auditable metadata, rustc commit `ac68faa2` inferred). Runtime facts come from running it against a local test page through a logging CDP proxy (every CDP frame captured), plus process and socket inspection.
- Source at tag v0.29.1 (matches the binary) and at main (v0.39.4, commit 04ba526). Paths below are relative to `cli/src/` in github.com/vercel-labs/agent-browser. Where main differs from 0.29.1, it says so.

All timings come from this Windows 10 machine, Chrome 151 headless, and a local static page. A process spawn from Git Bash costs about 25 to 35 ms of every number.

## 1. Architecture

| Part | What it is | Where |
|---|---|---|
| Client | The same Rust binary. It parses flags into a JSON command and opens one connection per command. It writes one line of JSON and reads one line back. | `connection.rs`: `send_command`, `send_command_once`, `exchange` |
| Daemon | The same binary with env `AGENT_BROWSER_DAEMON=1`. It runs a tokio multi-thread runtime. One daemon per `--session` name. | `main.rs` (env check), `native/daemon.rs`: `run_daemon`, `run_socket_server`, `handle_connection` |
| IPC | Unix: a Unix domain socket at `<socket dir>/<session>.sock`. Windows: TCP on 127.0.0.1. The port comes from a hash of the session name (`49152 + hash % 16383`), falls back to an OS port, and is written to `~/.agent-browser/<session>.port`. Newline-delimited JSON. There is no auth token; the only guard rejects lines that look like HTTP (`looks_like_http`). | `connection.rs`: `get_port_for_session`, `resolve_port`, `connect`; `daemon.rs`: `looks_like_http` |
| Concurrency | All commands for a session go through one `tokio::sync::Mutex<DaemonState>`, so they run strictly one at a time. | `daemon.rs`: `handle_connection` (`state.lock().await` around `execute_command`) |
| CDP | Hand-written client on `tokio-tungstenite`. A reader task resolves `oneshot` senders by id. Events fan out on a `broadcast` channel with 4096 slots, and per-session `mpsc` taps serve high-volume streams. No CDP crate. | `native/cdp/client.rs`: `CdpClient::connect_with_headers`, `send_command`, `subscribe` |
| Chrome | Spawns Chrome for Testing, which `agent-browser install` downloads to `~/.agent-browser/browsers/`. It uses `--remote-debugging-port=0` with a fresh temp `--user-data-dir` unless `--profile` is given, and reads the port back. It can also attach with `--cdp <port|url>`, `--auto-connect` (finds a running Chrome through `DevToolsActivePort`), or cloud providers. | `native/cdp/chrome.rs`: `launch_chrome`, `read_devtools_active_port`, `auto_connect_cdp` |
| Extra listener | Every daemon also opens a WebSocket stream server on an OS port (`<session>.stream`), used for live view and the dashboard. | `native/stream/` |

Launch flags observed on the live Chrome process (v0.29.1):

```
--remote-debugging-port=0 --no-first-run --no-default-browser-check --disable-background-networking
--disable-backgrounding-occluded-windows --disable-component-update --disable-default-apps
--disable-hang-monitor --disable-popup-blocking --disable-prompt-on-repost --disable-sync
--disable-features=Translate --enable-features=NetworkService,NetworkServiceInProcess
--metrics-recording-only --password-store=basic --use-mock-keychain --headless=new --hide-scrollbars
--enable-unsafe-swiftshader --user-data-dir=%TEMP%\agent-browser-chrome-<uuid> --window-size=1280,720
```

Attach sequence on first connect (captured): `Target.setDiscoverTargets`, `Target.getTargets`, `Target.attachToTarget {flatten}`, then `Page.enable`, `Runtime.enable`, `Runtime.runIfWaitingForDebugger`, `Network.enable` and `Target.setAutoAttach {flatten}` on the page session. Every command after that starts with `Browser.getVersion` as a liveness check (`execute_command` calls `is_connection_alive`), which adds 1 round trip per command.

On Windows the npm `.cmd` shim calls the exe directly. The Git Bash `sh` shim still runs `node bin/agent-browser.js`, which costs about 400 ms per call (471 ms against 59 ms for `get title`).

## 2. Hot path, per command

CDP sequences below come from the proxy log of v0.29.1. Each is preceded by `Browser.getVersion`. Round trips (RT) exclude that. Local CDP round trips took 0.5 to 2 ms each.

| Command | CDP calls (in order) | RT | Waiting it does | Wall time |
|---|---|---|---|---|
| `open <url>` | `Page.navigate`, wait for `Page.loadEventFired` on the broadcast, `Runtime.evaluate location.href`, `Runtime.evaluate document.title` | 3 + load | Waits for `load` (default `WaitUntil::Load`) only when `Page.navigate` returned a `loaderId`. Same-document navigation does not wait. `--wait-until networkidle` waits for 500 ms with no requests. | 104 to 131 ms warm |
| `back` / `forward` | `Runtime.evaluate history.back()`, then a fixed **500 ms sleep**, then `location.href` | 2 | `tokio::time::sleep(500)` in `handle_back` (0.29.1, `native/actions.rs`) | 587 ms |
| `snapshot` / `-i` | `DOM.enable`, `Accessibility.enable`, `Accessibility.getFullAXTree`, one `Runtime.evaluate` of a cursor-interactive scanner, then (when it finds any) `DOM.getDocument`, `DOM.querySelectorAll [data-__ab-ci]`, N parallel `DOM.describeNode`, a cleanup evaluate, `location.href` | 4 + N | None. No DOM-quiet wait before reading. | 66 to 104 ms small page; 431 to 458 ms at 300 table rows; **failed** at 1500 rows (see below) |
| `click @ref` | `DOM.scrollIntoViewIfNeeded`, `DOM.getBoxModel`, `DOM.resolveNode`, `Runtime.callFunctionOn` (hit test and actionability), `Input.dispatchMouseEvent` moved, pressed, released (each awaited in turn) | 7 | None after input. It returns before a navigation the click started has committed. | 70 to 116 ms |
| `click <css>` | One `Runtime.evaluate` (querySelector, scrollIntoView, rect, hit test), then 3 mouse events | 4 | None | 70 ms |
| `fill @ref` | `DOM.resolveNode`, `callFunctionOn focus()`, `callFunctionOn select(); value=''; dispatch input`, `Input.insertText` | 4 (main adds an `isConnected` check: 5) | None | 80 ms |
| `type @ref text` | `resolveNode`, `focus()`, then **one `Input.insertText` per character**; Enter/Tab/newline become `dispatchKeyEvent` down and up | 2 + len | Optional `--delay` between characters | 70 ms for 5 chars |
| `press Enter` | `Input.dispatchKeyEvent` keyDown, keyUp | 2 | None | 63 ms |
| `screenshot` | `Page.captureScreenshot {format:png, fromSurface:true}` | 1 | None | 123 to 158 ms |
| `wait <sel>` | `Runtime.evaluate` of a visibility check, polled every **100 ms** (`wait_for_selector`, `poll_until_true`) | 1 per poll | Polling | 68 ms when already present |
| `wait <ms>` | `tokio::time::sleep`, no CDP | 0 | | 224 ms for 100 |
| `get text <sel>` | `Runtime.evaluate querySelector` (returns object), `callFunctionOn innerText`, `location.href` | 3 | | 64 ms |
| `eval` | `Runtime.evaluate {awaitPromise, returnByValue}`, `location.href` | 2 | | 63 ms |

Function names: `interaction.rs`: `click_element`, `dispatch_click`, `fill`, `type_text`, `type_text_into_active_context`, `press_key_with_modifiers`. `element.rs`: `resolve_element_center`, `resolve_element_object_id`, `check_node_interception`, `scroll_node_into_view`, `is_detached`, `resolve_by_selector`. `browser.rs`: `navigate`, `wait_for_lifecycle`, `poll_network_idle`.

How refs map to nodes: `RefMap` (`element.rs`) stores `{backend_node_id, role, name, nth, frame_id}` per ref in the daemon. The backend node id comes straight from the AX node's `backendDOMNodeId`, so no extra call is made during snapshot. When a node goes stale, `find_node_id_by_role_name` refetches the full AX tree and matches role, name and nth. Iframes: cross-origin frames get their own flattened session; same-origin frames resolve through `DOM.getFrameOwner`.

Where its speed comes from:

1. A native client with no runtime start. The exe round trip for `get title` takes 59 ms, mostly process spawn. In v0.27.2 they removed a 150 ms "settle sleep" from `ensure_daemon` (changelog #1432).
2. No settle after actions. Click, fill, type and press return as soon as the last CDP reply arrives.
3. Refs held as backendNodeIds in the daemon, so a ref click needs no in-page lookup.
4. One page evaluate for CSS-target clicks (resolve, scroll and hit test together).
5. `Input.insertText` for fill and for printable characters in type, instead of keyDown/char/keyUp.
6. Network idle is computed from CDP events already on the socket, with no polling.
7. Snapshot work is one native AX call. On small pages it is cheap.

Where it is slow or fragile:

- `back`/`forward` sleep a fixed 500 ms (0.29.1).
- Every ref click makes 7 sequential round trips and none are pipelined. Locally that costs little; over a WSS cloud browser at 30 ms RTT it costs over 200 ms.
- The snapshot fetches the whole AX tree, even for `-i`. At 1500 table rows the AX payload was **9.9 MB** and took 1.4 s, then 1500 `DOM.describeNode` calls ran for the cursor scan. The CLI printed `Invalid response: EOF while parsing ... (after 5 retries)` after 14 to 20 s. The daemon finished each attempt in about 2.7 s, but the response never reached the client. On the same page surf's `snap` took 198 to 506 ms (146 KB, full output).
- The cursor-interactive scan calls `getComputedStyle` on every element in `body` on every snapshot.
- No wait for the DOM to go quiet before a snapshot, and no wait for a navigation after a click. Correctness depends on the agent calling `wait`.

## 3. Snapshot format

- Source: `Accessibility.getFullAXTree` (`snapshot.rs`: `take_snapshot`, `build_tree`, `render_tree`). The tree is not built from a DOM walk.
- Output is a YAML-like tree: `- role "name" [level=1, checked=false, expanded=false, ref=eN]: value`, with `clickable [cursor:pointer, onclick]` for elements found by the cursor scan.
- Refs go on INTERACTIVE_ROLES (button, link, textbox, checkbox, combobox, option, tab, menuitem and others), on CONTENT_ROLES with a name (heading, cell, listitem, region, main, navigation and others), and on cursor-interactive elements. Duplicate role+name pairs get `nth`.
- Filters: `-i` keeps interactive only, `-c` drops empty structural nodes (`compact_tree`), `-d N` limits depth, `-s <css>` scopes to the AX nodes whose backendDOMNodeId lies under that subtree, `--urls` adds hrefs (2 parallel calls per link). Main adds `--delta` (changes since a baseline) and `diff snapshot`.
- Ref numbering is not in document order. On the 300-row page a cell got `e3` and the link inside it `e1202`. The `-i` output was 77 KB for 300 rows against 28 KB for surf's full snapshot, because every table cell gets its own line and ref.
- Ref stability: 0.29.1 reused numbers on an unchanged small page and renumbered after `diff snapshot`. Main adds durable refs (#1812): `RefMap::durable_ref` keys `(session, frame, loaderId, backendNodeId)` to a ref, so surviving elements keep their ref across same-document changes, and a navigation invalidates them without recycling ids.

## 4. Feature list (main unless marked)

Core: `open`, `click [--new-tab]`, `dblclick`, `type`, `fill`, `press`, `keyboard type|inserttext`, `keydown`, `keyup`, `hover`, `focus`, `check`, `uncheck`, `select` (multi), `drag`, `upload`, `download <sel> <path>`, `scroll`, `scrollintoview`, `wait <sel|ms> | --text | --url | --load | --fn`, `screenshot [--full] [--annotate] [--if-changed --threshold]`, `pdf`, `snapshot`, `eval`, `connect`, `close [--all]`, `back`, `forward`, `reload`.

Reads: `get text|html|value|attr|title|url|count|box|styles|cdp-url`; `is visible|enabled|checked`; `read [url]` (Markdown extraction, tries `.md` and `llms.txt`).

Locators: `find role|text|label|placeholder|alt|title|testid|first|last|nth <value> <action>`.

Low-level input: `mouse move|down|up|wheel`; `tap`, `swipe`, touch (iOS); `--input-mode instant|smooth|human` with curved mouse paths.

Settings: `set viewport|device|geo|offline|headers|credentials|media`, user agent, timezone, locale, permissions, color scheme.

Network: `network route <url> [--abort|--body]`, `unroute`, `requests [--filter]`, request detail, response body, `har start|stop` with bodies, `--proxy` with auth, `--allowed-domains`.

State and auth: `cookies get|set|clear` (set imports JSON, cURL or Cookie-header files), `storage local|session get|set|clear`, `state save|load` (cookies plus local and session storage per origin, optional AES-256-GCM encryption through `AGENT_BROWSER_ENCRYPTION_KEY`), `--session-name` auto save and restore, `--restore` with validation checks, `--profile <Chrome profile|dir>`, `profiles`, `auth save|login|list|show|delete` (credential vault, plugin credential providers), `--headers` scoped to an origin.

Tabs: `tab new|list|close|<n>`, `window new`, `frame <sel>`, `mainframe`, `dialog`, `--pin-tab` binding a session to a CDP target.

Debug: `console`, `errors`, `highlight`, `inspect` (DevTools proxy), `trace start|stop`, `profiler start|stop`, `record start|stop|restart` (screencast to WebM/MP4 through ffmpeg, `--cursor`, `--contact-sheet`), `diff snapshot|screenshot|url`, `clipboard`, `vitals`, `a11y` (embedded axe-core), `react tree|inspect|renders|suspense`, `pushstate`, `addinitscript`/`--init-script`, `--extension`.

Platform: `--engine chrome|lightpanda|obscura`, `-p ios|browserbase|kernel|browseruse|browserless|agentcore|<plugin>` (`native/providers.rs`), Safari/iOS through WebDriver (`native/webdriver/`), `stream enable|disable|status` (WebSocket live view with input), `dashboard` (web UI, port 4848), `chat` (natural-language driver through the Vercel AI Gateway), `mcp [--tools core,network,state,debug,tabs,react,mobile,webmcp,all]` (155 tools), WebMCP page tools, `plugin add|list|run`, `skills list|get`, `batch [--bail]`, `confirm|deny` with `--action-policy` and `--confirm-actions`, `--content-boundaries`, `--max-output`, `doctor [--fix]`, `install`, `upgrade`, `session list`, `--namespace`, a default idle timeout of 1 hour.

## 5. Gap table

Checked against `src/help.txt` and a grep of `src/*.js`.

### Features agent-browser has and surf lacks, ranked by how often an agent would reach for them

| Rank | Feature | agent-browser | surf today |
|---|---|---|---|
| 1 | Element reads without eval: `get value|attr|count|box`, `is visible|enabled|checked` | yes | Only `text`/`html`; everything else needs `eval` |
| 2 | JS predicate wait (`wait --fn "expr"`) | yes | No. `wait` covers text, url, load, gone and idle. |
| 3 | `cookies set` and `storage set` (inject a token or session) | yes | `cookies get|clear` and `storage` read only |
| 4 | `state save|load` to a portable JSON file | yes, with encryption | No. Persistent profiles cover the same-machine case. |
| 5 | Request mocking: `network route --body|--abort`, `unroute`, response body of a request | yes | `network` lists requests; `fast` blocks by type; no mocking, no bodies |
| 6 | `set headers` (origin-scoped auth header), `set credentials` (HTTP basic auth) | yes | no |
| 7 | Interactive-only snapshot filter (`-i`), depth limit | yes | `snap "<css>"` scoping exists, but no interactive-only or depth mode |
| 8 | Semantic `find role|label|placeholder|testid ... <action>` in one call | yes | `find` locates by text; actions take `role=` selectors |
| 9 | Emulation: `set media dark`, geolocation, offline, timezone, locale, device presets, user agent | yes | `viewport` presets only |
| 10 | Low-level input: `mouse down|up|move|wheel`, `keydown|keyup`, `keyboard inserttext` | yes | `clickxy`, `drag`, `press`, `type` |
| 11 | Safety: `--allowed-domains`, action policy, confirm categories, content boundaries | yes | no |
| 12 | HAR capture, trace, CPU profiler, video record | yes | no |
| 13 | Screenshot diff and `--if-changed`, `diff url` | yes | `--diff` on snapshots only |
| 14 | Auth vault (`auth save|login`) | yes | No. Saved Chrome passwords in the profile do this job. |
| 15 | `read <url>` Markdown fetch with llms.txt discovery | yes | `text` on the rendered page |
| 16 | Cloud providers, iOS, Lightpanda, live stream, dashboard, `chat` | yes | no (outside surf's scope) |
| 17 | MCP tool profiles (155 tools grouped) | yes | MCP server with one surface |

### Features surf has and agent-browser lacks

| Feature | surf | agent-browser |
|---|---|---|
| Human handoff for CAPTCHA/2FA (`handoff` with `--url`/`--text`/`--gone` completion, banner, return to headless with tabs and form values) | yes | No. You restart headed by hand. |
| `show`/`hide`: same profile, same tabs, headed and headless toggled in place | yes | `--headed` is set at launch |
| Wall hints after open and actions (CAPTCHA, bot check, login, sign-up, OTP) | yes | no |
| FedCM chooser handling (`fedcm`) in headless | yes | no |
| Several named agents on one profile with their own tabs and lanes, running concurrently | yes | One session holds one global mutex; parallel work needs separate sessions, which means separate browsers |
| System Chrome with a persistent real profile by default, no automation banner, Google sign-in in `show` | yes | Default is Chrome for Testing with a throwaway temp profile; `--profile` reuses one |
| Action output reports navigation, new tab, popup closed, dialog and download | yes | Prints `✓ Done` |
| Settle after actions (DOM quiet, own fetch/XHR, navigation commit) so the next snap sees the result | yes | none |
| Covered/off-screen click recovery (scroll, force, JS click, reported) | yes | Errors with the blocker name |
| Snapshot built for reading: tables as rows, link targets, folded long lists, text blocks, 15000-char cap | yes | AX tree: one line per cell |
| Large pages: 1500-row table snapped in 0.2 to 0.5 s | yes | failed (see section 2) |
| Google Docs/Sheets/Slides export through `text` | yes | no |
| `scroll @e` inside a panel with "end reached" | yes | `scroll` takes a selector, no end detection |
| `clickxy --scale` and `at x y` for screenshot coordinates | yes | `mouse move` + `down`/`up` |
| Per-call auth token on the daemon port | yes | No token; on Windows any local process can drive the browser over TCP |
| `setup` writes instructions into installed agents; `do` hands a task to an agent CLI | yes | `skills get` |
| `back` without a fixed sleep (120 ms against 587 ms) | yes | 500 ms sleep |

## 6. Head-to-head timing on the same page (warm, ms, client process included)

| Command | agent-browser 0.29.1 | surf (surf.exe) |
|---|---|---|
| url / title | 59 to 60 | 67 to 80 |
| open (warm, small page) | 104 to 131 | 159 |
| back | 587 | 120 |
| snapshot, small page | 66 to 104 | 64 to 80 |
| snapshot, 300 rows | 431 to 458 | 84 to 103 |
| snapshot, 1500 rows | failed after 14 to 20 s | 198 to 506 |
| click | 70 to 116 | 112 to 160 |
| fill | 80 | 168 |
| press | 63 | 87 to 120 |
| screenshot | 123 to 158 | 121 to 263 |
| wait 100 | 224 | 264 |
| cold start (daemon + Chrome + open) | 3900 to 4100 | 1219 to 1660 |

Daemon-side times from `surf --json batch` on the 1500-row page: url 1, snap 59, screenshot 62, click 44, wait 100 105, press Tab 55. surf loses on actions by 30 to 90 ms, and nearly all of that is settle and Playwright overhead. It wins on snapshot size and speed for real pages, on back/forward, and on cold start.

## 7. Recommendations to make surf faster than agent-browser

Ordered by expected gain per unit of work.

1. **Move settle off the reply path (deferred settle).** Today `act()` in `src/commands.js` awaits `fast.finish()` (barrier evaluate plus a 20 ms quiet window, up to 250 ms) before replying. Instead, reply as soon as the barrier evaluate returns. That evaluate already shows whether a navigation was requested (`h.sig`), whether a popup target exists (`tg.n`), and whether a dialog opened. Keep the rest of `finish()` running as a promise stored on the lane (`lane.pending`). Every next command on that lane, `snap` and reads included, first awaits `lane.pending`. The agent's think time (seconds) hides the settle. Report the navigation from the barrier signal ("navigating -> <requested url>"). The next command prints the final URL if it differs. Expected: click drops to about 45 to 60 ms wall time, below agent-browser's 70, while snapshots stay correct, which agent-browser cannot claim.
2. **Skip the quiet window when nothing happened.** In `fastact.js` `POST`, return at once when `q.n === n0` after one `requestAnimationFrame` and no navigation, fetch or target signal. On a static page, fill and type already skip the window. Clicks should too when the MutationObserver counter did not move.
3. **Raw CDP screenshots.** Replace `page.screenshot` with `Page.captureScreenshot {format, quality, fromSurface:true, optimizeForSpeed:true}` on the session surf already owns in `fastact.js` `hook()`. For `--full`, use `captureBeyondViewport:true` with a clip from `Page.getLayoutMetrics`. Default to JPEG q80 when the output goes to a model. Playwright adds caret hiding, font waits and animation handling, which caused the 263 ms outliers.
4. **Pipeline every multi-call action.** surf already sends mouseMoved, pressed and released together. Do the same for press (keyDown and keyUp in one `Promise.all`), hover, and `type`. For `type` without `--delay`, send one `Input.insertText` for each run of printable characters and keyDown/keyUp only for Enter and Tab, instead of Playwright `keyboard.type` (3 events per character). Over a remote browser each saved round trip is worth 20 to 50 ms.
5. **Event-driven waits.** For `wait <sel>`, `--text` and a new `--fn`, run one `page.evaluate` that returns a Promise resolved by a MutationObserver plus a `setTimeout` cap. That beats agent-browser's 100 ms polling by up to 100 ms per wait. Add `wait --fn` at the same time (gap 2).
6. **Keep the snapshot DOM walk, guard the cost.** The DOM walk beats the AX-tree approach by 4 to 5 times at 300 rows and keeps working at 1500, so do not switch to `Accessibility.getFullAXTree`. Two cheap additions: (a) `snap -i` that emits only `@e` lines plus their heading context, for agents that only want targets; (b) cache `getComputedStyle` per element inside the walk and skip subtrees with `content-visibility:hidden` or `display:none` before reading styles.
7. **Ref fallback by role and name.** Store `{role, name, nth}` next to each ref in `window.__surfRefs`, and mirror them in the daemon keyed by page. When a ref is gone after a same-document re-render, re-resolve by role+name+nth in one evaluate instead of failing with "re-snap". That saves the agent a whole snap round trip (60 to 500 ms plus model tokens) on React re-renders.
8. **No per-command liveness probe, warm connections.** Do not copy agent-browser's `Browser.getVersion` before every command; detect a dead Chrome from the connection's close event instead. Make sure `surf.exe` reuses an HTTP keep-alive connection inside `batch`. The cost of 8 to 15 ms over agent-browser on `url` lies in the client: measure `surf.exe url` against a bare HTTP GET to find whether the time goes to process start, the HTTP stack or JSON.
9. **Make the Git Bash path use the exe.** If any `surf` shim on PATH runs `node bin/surf.js`, point it at `bin/surf.exe` the way agent-browser's `.cmd` shim does. A Node shim costs about 400 ms per call.
10. **Close cheap feature gaps on the fast path.** Add `get value|attr|count|box` and `is visible|enabled|checked` as single-evaluate commands (gap 1), plus `cookies set` and `storage set` (gap 3). Each removes an `eval` the agent would otherwise compose, along with its retries.

## Evidence files

Raw evidence is in the session scratchpad, not in this repo: the CDP proxy log (`cdp.log`), the proxy script (`tools/cdpproxy.js`), the test pages (`tools/site/`), and the REA output (`rea-rust.json`).
