# surf

surf gives an AI agent a persistent Chrome that stays logged in. A background daemon owns a real Chrome with its own profile, headless by default. The agent talks to it through short shell commands. Instead of screenshots, `surf snap` returns the page as compact text with refs like `@e3` that the agent clicks and fills. Because Chrome stays warm, a command takes about 0.2 seconds on the Node client, not the two seconds a browser launch costs. When a site needs a login, you run `surf show`, sign in once in a normal Chrome window, and the agent keeps that session from then on.

## Install

Download the one file for your computer from https://github.com/A5harib/surf/releases/latest and run it. Everything is inside; `surf update` gets the next version. It needs Google Chrome (or Chromium).

From source: Node 20 or newer. Set `SURF_CHROME` to the binary path if surf cannot find it.

```sh
git clone <repo-url> surf && cd surf   # TODO: confirm repo URL or npm package name
npm install
```

Put `bin/` on your PATH so `surf` resolves, or install the checkout globally with `npm i -g .`. The package is marked private, so it cannot be published to npm by accident. <!-- TODO: confirm exact PATH steps per OS -->

Optional, for faster startup, build the native client. This needs a Rust toolchain.

```sh
sh scripts/build-client.sh   # writes bin/surf.exe (bin/surf on macOS and Linux)
```

<!-- TODO: confirm whether the Rust binary is picked up automatically ahead of bin/surf.js on PATH -->

## 60-second tour

The first command starts the daemon and Chrome. Cold start was 2.2 seconds on the test machine.

```console
$ surf open example.com
Example Domain
https://example.com/

$ surf snap
# Example Domain
url: https://example.com/
viewport 1264x749, scroll 0/33px (0%)
This domain is for use in documentation examples without needing permission. ...
@e1 link "Learn more" -> https://iana.org/help/example-domains
```

Every later call hits the warm daemon. Here is a login form. `--snap` returns the page after the action.

```console
$ surf open file:///tmp/login.html --snap
# Acme sign in
[h1] Sign in to Acme
[form]
  Email
  @e1 textbox "Email" type=email
  Password
  @e2 textbox "Password" type=password
  Remember me
  @e3 checkbox "Remember me" [unchecked]
  @e4 button "Sign in"
@e5 link "Need help?" -> /help

$ surf fill @e1 ana@example.com
ok
$ surf fill @e2 hunter2
ok
$ surf check @e3
ok
$ surf click @e4 --snap
...
  @e1 textbox "Email" value="ana@example.com" type=email
  @e2 textbox "Password" value=••• type=password
  @e3 checkbox "Remember me" [checked]
  @e4 button "Sign in" [focused]
@e5 link "Need help?" -> /help
Welcome back, ana@example.com
```

Passwords are masked in snapshots. Several commands in one call:

```console
$ surf batch "open example.com ;; snap --max 300 ;; screenshot"
```

A stale ref fails with a fix in the message, and exit code 1:

```console
$ surf click @e99
error: ref @e99 is gone (page changed or navigated). Run "surf snap" for fresh refs.
```

Run `surf help` for every command. `surf text` returns readable page text without refs, which is cheaper for long articles. `surf screenshot` saves a PNG and prints its path.

## Sign in once with surf show

```console
$ surf show
visible window open on the surf profile. Sign in to anything, then run "surf hide" or just close the window.
```

`surf show` restarts Chrome on the same profile as a normal visible window, with your open tabs kept. There is no automation banner, so Google sign-in and the password manager work. Sign in to the sites your agent needs. Cookies, logins and saved passwords stay in the profile. Run `surf hide`, or close the window, and the next command runs headless again with those logins.

Tip: sign in to Chrome sync inside the `surf show` window. Your saved passwords and autofill from your main Google account then come across, and you do not retype each login.

CAPTCHAs and two-factor prompts need a person. Use `surf show` for those too.

## One browser on all your computers

Run `surf remote connect`, sign in with Google and press "Link this computer". Do the same on your other computers. Logins, logouts and the tabs of your Surf window are then the same everywhere, encrypted, and each Google account only ever sees its own. Details and limits: [docs/new-machine.md](docs/new-machine.md).

## Remote mode: your browser on your phone

Remote mode puts surf's browser on your phone. When an agent hits a sign-in wall or a CAPTCHA, your phone gets a notification. You tap it, get past the wall in a live view of the tab, and press Hand back. The agent carries on with the login saved.

The site is https://surf-remote.vercel.app. Sign in with Google: each account sees only its own computers.

Pair the computer once:

```console
$ surf remote connect
pairing code: K7QX-M3TD
enter it at https://surf-remote.vercel.app/#pair after signing in with Google (it expires in 10 minutes)
waiting for the code...
paired as "DESKTOP-JEQ5OB1"
online as "DESKTOP-JEQ5OB1" (tailscale tunnel https://desktop-jeq5ob1.tail4231c4.ts.net:8443)
```

On the phone:

1. Open https://surf-remote.vercel.app and sign in with Google.
2. The browser opens the pairing box. Type the code the computer printed.
3. Under Notifications, press Turn on. On iPhone, add the site to the home screen first (Share, then Add to Home Screen) and turn notifications on from the installed app.

The computer shows up as online, with each surf profile, its open tabs and what each agent is doing. Open live shows a profile's browser. Stop shuts that profile's browser down. A live link can carry an address, `live.html?device=<id>&profile=<name>&url=example.com`. The page shows the address with Open and Cancel, and loads nothing until you press Open. Only http and https addresses are allowed.

Day to day:

- Once paired, credentials stay saved in `remote.json` (user-only permissions). Running `surf remote connect` again reuses the saved pairing without asking for a new code.
- `surf remote autostart on` installs a per-user logon entry (no admin needed) so the connector starts automatically in the background when you sign in. Turn it off with `surf remote autostart off`.
- `surf remote start` brings the computer online manually. `surf remote stop` takes it offline. `surf remote status` shows pairing, tunnel, and autostart state.
- `surf remote unpair` stops the connector, disables autostart, revokes the device on the site, and deletes `remote.json` (you can also press Remove on the dashboard).
- The connector reconnects automatically with capped exponential backoff when the network, site, or tunnel drops. The phone session stays signed in for 365 days with automatic sliding refresh.
- An agent runs `surf handoff "GitHub wants you to sign in"` when it needs you. While the computer is online this goes to your phone instead of a desktop window. The command waits, then prints `done: handed back by <you> after 40s` when you press Hand back. Pass `--local` for the desktop window anyway.
- Every takeover is logged on the dashboard: who opened it, when, which computer and tab, and how it ended.

How it stays private:

- The computer only makes outbound connections. A Tailscale Funnel on port 8443 carries the live view, so there is no router port to open. cloudflared is the fallback (`--tunnel cloudflared`).
- The connector on the computer listens on 127.0.0.1 and refuses anything without a live token signed by the site for that computer. A token lasts 90 seconds, works once, and only from the site's own pages. Eight bad tokens from one address lock it out for 15 minutes.
- Chrome's debugging port stays on 127.0.0.1 and never goes through the tunnel.
- Secrets live in Doppler (`html-2`, config `prd_surf-remote`). `scripts/site-env.sh` copies them into the Vercel project.
- Vercel builds the site from GitHub. A push to master that changes `site/` deploys to production. Other pushes skip the build.

`docs/remote/` has phone screenshots and the design notes. `node test/remote/run.js` tests the security rules locally. `doppler run -p html-2 -c prd_surf-remote -- node test/remote/e2e.mjs` runs the whole flow against the real site from a phone-sized browser.

## Use it from any agent

surf needs no API key. It is a shell tool, so any agent that can run shell commands can use it, on that agent's own subscription.

<!-- TODO: confirm the `surf setup`, `surf mcp` and `surf do` commands and flags below once src/setup.js, src/mcp.js and the do command land -->

`surf setup` writes the surf instructions into the global instruction file of each agent it finds installed:

| Agent | File |
|---|---|
| Claude Code | `~/.claude/skills/surf/SKILL.md` |
| Gemini CLI and Antigravity | `~/.gemini/GEMINI.md` |
| Codex | `~/.codex/AGENTS.md` |
| opencode | `~/.config/opencode/AGENTS.md` |

In the shared files, surf owns only the block between `<!-- surf:start -->` and `<!-- surf:end -->`. Running `surf setup` again replaces that block and leaves the rest of the file alone, so re-run it after you update surf.

For MCP clients, `surf mcp` starts an MCP server over stdio. Add it to the client's MCP config as a command named `surf` with the argument `mcp`. <!-- TODO: confirm tool list and config snippet -->

`surf do "<task>"` hands a task to an installed agent CLI in headless mode, so it runs on that agent's existing login. Pick the agent with `--agent`.

```console
$ surf do "find the cheapest flight to Lisbon next Friday" --agent gemini
```

| `--agent` | Runs |
|---|---|
| `claude` | `claude -p` |
| `gemini` | `gemini -p` |
| `codex` | `codex exec` |
| `opencode` | `opencode run` |

<!-- TODO: confirm exact flags passed to each agent CLI, default agent when --agent is omitted, and how the task text is quoted -->

## Sessions

By default everything lives in this repo's `home/` folder: the Chrome profiles, `daemon.json`, `daemon.log` and screenshots. Two ways to get a separate browser with its own logins:

- `surf --session work open example.com` uses `home/sessions/work`.
- `SURF_HOME=/some/dir surf ...` moves the whole home.

Each session has its own daemon and its own Chrome. `surf status` shows which one you are talking to. `surf stop` shuts down the current session.

## Security

- The daemon binds to 127.0.0.1 on a random port. Every request needs a random token that is regenerated on each start and stored in `daemon.json`. Other machines cannot reach it.
- The profile holds real logins, cookies and possibly saved passwords. Treat `home/` like a password store. The `a5harib` profile's logins, cookies, sessions, passwords and extensions are committed on purpose (see `.gitignore`), so keep this repo private.
- Anyone who can run `surf` as your user can use those logins. That includes every program and agent running under your account. Do not run surf on a shared account.
- An agent that drives surf can act as you on any site you signed in to. Sign in only to what the task needs. Use `--session` to keep a low-trust profile apart from your main one.
- Agents should never ask for or type passwords. The instructions surf installs tell them to send you to `surf show`.

## Limits

- One command at a time per session. The daemon queues the rest. For parallel work, use separate sessions.
- A CAPTCHA, two-factor prompt or "confirm it is you" screen still needs a person, through `surf show`.
- Refs last until the page navigates or changes a lot. Re-run `surf snap`.
- `snap` shows what is visible and caps output at 15000 characters by default. Raise it with `--max N`.
- Chrome locks a profile. Do not point your everyday Chrome at `home/profile` while the daemon runs.
- surf is built for one person's machine. It is not a hosted or multi-user browser service.

Setting up on another machine: [docs/new-machine.md](docs/new-machine.md).

More detail on the design is in [docs/architecture.md](docs/architecture.md). Agent instructions are in [SKILL.md](SKILL.md).
