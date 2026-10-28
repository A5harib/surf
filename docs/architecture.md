# Architecture

surf has three parts: a thin client, a long-lived daemon, and a real Chrome that the daemon owns.

```
agent shell --> surf (client) --HTTP--> daemon --CDP--> Chrome (<repo>/home/profile)
```

## Client

`bin/surf.js` parses arguments, finds the daemon, starts it if it is not running, sends the commands, and prints the results. It imports no browser library, because startup time is what an agent pays on every call. The Rust client (`bin/surf.exe`, built by `scripts/build-client.sh`) does the same job without the Node startup cost and behaves identically. <!-- TODO: confirm Rust client parity and measured startup time once built -->

Exit code is 1 if any command in the call failed. Errors go to stderr as `error: ...`.

## Daemon

`src/daemon.js` is a small HTTP server on 127.0.0.1 with a random port. It owns one `Session`, which owns Chrome and one Playwright connection. Each request may carry an agent id (`--agent` or `SURF_AGENT`, sent as `agent` in the body). `src/multi.js` gives every id its own lane, its own tabs and its own current tab: one agent's requests run in order, different agents run at the same time on separate pages. Requests without an id share one lane, so two such clients calling at once get queued, not interleaved, as before. Commands that change the browser for everyone (show, hide, handoff, fast, stop) run alone and are refused while another agent is mid-command. Tabs of an agent idle for 15 minutes (`SURF_AGENT_IDLE_MINUTES`) are closed.

The daemon stays alive until `surf stop`. Chrome stays alive with it. That is the speed story: a command costs a few CDP round trips, not a browser launch.

## Chrome over CDP

The daemon spawns the system Chrome itself with `--user-data-dir=<home>/profile` and `--remote-debugging-port=0`, reads the chosen port from `DevToolsActivePort`, and connects with `chromium.connectOverCDP`. It does not call `playwright.launch`.

Why real Chrome and not bundled Chromium, and why not Playwright's launcher:

- Playwright's launcher adds `--enable-automation`, which shows an automation banner and makes Google refuse some sign-ins. Spawning Chrome directly avoids it.
- Chrome's own password manager and Chrome sync work in the visible window. Saved passwords persist in the profile.
- Sites treat a stock Chrome profile with history and cookies as a normal user. Headless mode gets a normal user agent string, without the "HeadlessChrome" token.
- `surf show` can reopen the identical profile as a normal window. Nothing is copied or exported.

Headless runs with `--headless=new`. `surf show` closes that Chrome and relaunches the same profile headed, keeping the open tab URLs. Closing the window drops back to headless on the next command. Chrome locks a profile, so only one Chrome per profile runs at a time.

## Latency

Measured on a Windows 10 machine, Chrome 155, Node 24, site example.com:

| Call | Time |
|---|---|
| `node -e 0` (bare Node start) | 0.09 s |
| `surf open example.com`, cold (starts daemon and Chrome) | 2.2 s |
| `surf url`, warm, Node client | 0.19 to 0.25 s |

Roughly half of a warm call is Node booting the client. The Rust client removes that part. <!-- TODO: add warm timing for the Rust client -->

## Protocol

State lives in `<home>/daemon.json`: `{ "port", "token", "pid", "started" }`. `<home>` is `SURF_HOME`, else `<repo>/home`, and `--session <name>` selects `<home>/sessions/<name>`.

- The token is 16 random bytes in hex, new on every daemon start. Every request must send it in the `x-surf-token` header or gets a 403.
- `GET /health` returns `ok`. The client uses it to check that `daemon.json` is not stale.
- `POST /run` takes `{"cmds":[{"cmd","args","flags"}, ...], "agent"?: "name"}` and returns `{"results":[{"ok","out","ms"} | {"ok":false,"error","ms"}]}`. A failed command stops the rest of the batch unless it carries `flags.continue`.
- The daemon log is `<home>/daemon.log`. Screenshots default to `<home>/shots/`.

## Snapshots

`snap` runs one function in the page. It walks the visible DOM, prints headings, text blocks, landmarks and interactive elements, and stores each interactive element in `window.__surfRefs` under `e1`, `e2`, and so on. A later `click @e3` looks up that map. After navigation the map is gone, which is why refs go stale and the error tells you to re-snap. Output is capped at 15000 characters by default (`--max N`).
