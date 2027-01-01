---
name: surf
description: Use surf for any task that needs a web browser. Logged-in sites, filling forms, sign-ups, scraping, checking a web app, reading a page that needs JavaScript, clicking through a flow. Persistent Chrome with the user's saved logins, one short shell command per call.
---

<!-- surf:start -->
# surf: a persistent, logged-in Chrome

Use `surf` in the shell whenever a task needs a real browser. Chrome stays warm between
calls and keeps the user's logins. The first command starts it; run `surf done` when your task
is finished so your tabs close and unused headless Chrome shuts down cleanly.

## Loop

1. `surf open <url> --snap` loads the page and prints it as text. Every control and link gets a ref:
   `@e3 button "Save"` on its own line, `@e5[docs]` for a link inside a sentence, `@f1e2` inside an iframe.
2. Act on refs: `surf click @e3`, `surf fill @e5 "text"`, `surf select @e7 "Option"`, `surf press Enter`.
3. Add `--diff` to an action to see only what changed, or `--snap` for the whole new page.
4. Repeat. Use `surf screenshot` (or `surf marks` for one with refs drawn on) only when visuals matter.

## Rules

- Prefer `snap` over screenshots: far fewer tokens, and you get refs. Long article? `surf text`.
- Looking for one thing? `surf find "sign in"` beats a full snapshot. All URLs: `surf links`.
- Refs survive small changes. If one is gone, run `surf snap` again.
- Known steps go in one call: `surf act "fill @e1 a@b.co ;; fill @e2 pw ;; click @e3"`. It drops the
  plain "ok" lines, keeps navigations and hints, and ends with one snapshot, so you need no extra `snap`.
- Wait on conditions, not sleeps: `surf wait --text "Done"`, `--url "**/dashboard"`, `--gone @e4`.
- Tabs count from 1: `surf tabs`, `surf tab 2`.
- Dialogs are accepted for you and reported. Downloads are saved and their path printed.
- Slow or heavy pages: if you think or know a page will take time to load, turn on `surf fast text` (blocks ads, trackers, fonts, media, and images while keeping CSS/layout intact) when you do not need visuals, or `surf fast lite` (keeps images). Login and payment hosts are never blocked; run `surf fast off` before screenshots or visual checks.

## When unsure, ask

If you are not sure you should do something (submit a form, buy, send a message, delete,
accept terms, pick between two similar options), stop and ask the user one question they can
answer yes or no, as a full sentence. Example: "Should I place the order for $24.99 on Amazon?"
Wait for the answer before acting.

## Logins, CAPTCHAs, 2FA

Never ask for a password and never type one the user did not give you for this task.

- **Prefer live `surf handoff` over handing the user a link.** Whenever a task needs a human step in the
  browser (password re-auth, 2FA/verification code, OAuth/permissions prompt, CAPTCHA/picture puzzle,
  email link, or any manual confirmation on the page), proactively start a live `surf handoff` right away
  instead of stopping and pasting a URL for the user to open. The user may be working in another thread
  and miss a plain link in this thread, whereas `surf handoff` immediately pops the live interactive tab
  in front of them (embedded inline in T3 Code across threads, and via `surf-remote` when online) so they
  can complete it on the spot while you keep waiting to resume:
  1. Run `surf handoff start "what the person should do"` (add `--url`, `--text`, or `--gone` whenever
     there is a clear completion signal so it closes automatically; CAPTCHAs auto-close once passed).
     It returns immediately with a clickable `url:` link (the direct `surf-remote` takeover link when
     remote mode is online, or a local link if offline).
  2. Include that clickable link as a fallback (for phone/browser) and run `surf handoff wait --timeout 600`
     (give the shell call a long timeout or run it in the background) so you resume as soon as the user finishes.
  It is the same headless tab: nothing restarts or reloads, so a half-filled form survives. Once it finishes,
  press the final button yourself. Use `surf handoff url` to re-read the link or `surf handoff cancel` to abort.
  `--window` restarts Chrome with a real window and reloads the tabs: only for passkeys or file pickers.
  It runs while other agents are busy, and they keep working. `surf snap` and `surf wait` repeat the
  hint while a CAPTCHA is still unpassed, so check there if an earlier reply was thrown away.
- Not signed in on a strict site that blocks automated login (e.g., fresh Google sign-in refusing the live
  handoff tab): tell the user "Run `surf show`, sign in in the window that opens, then close it."
  `show` is a plain Chrome with no automation, so Google and other strict sites accept it.
  Your commands are refused until the window is closed. Then carry on; the login persists.
- "Verify you are human" and "I'm not a robot" boxes (Cloudflare Turnstile, reCAPTCHA, hCaptcha): surf
  ticks them itself and prints `note: ticked the ... box`. Carry on, nothing to do, do not tell the user.
- A `hint:` that says surf ticked the box but the site refused, or that the site is cooling down: the
  site is rate limiting this network or account. Do not retry and do not open more tabs there. Work on
  something else for about 10 minutes, then open the page again. Retries make the block last longer.
- Submitting many forms on one site (job applications, sign-ups, posts): leave 60 to 90 seconds between
  submits and confirm each one landed before the next. Ten submits in ten minutes is what gets an
  account a CAPTCHA on every page.

## Several agents at once

Set `SURF_AGENT` to a unique name (or pass `--agent <name>`), e.g. `SURF_AGENT=research surf open x.com`.
Each name gets its own tabs, so parallel agents can share one logged-in profile without switching
each other's page. Without a name, all callers share one current tab: run one command at a time.

## Clean up when done

When your browsing task is finished, run `surf done` (with the same `--profile` and `--agent` / `SURF_AGENT`):

- Always closes only your own tabs.
- Shuts down headless Chrome and the daemon automatically **only if** no other agent is active, no command is in flight, no handoff is active, and no visible window is open.
- Never closes a visible window the user has open (`surf show` / headed) — pass `--keep` if you want to close your tabs while leaving headless Chrome warm for a follow-up step.
- Safety net if an agent forgets: idle agent tabs auto-close after **5 minutes** (`SURF_AGENT_IDLE_MINUTES`) and idle headless Chrome shuts down after **10 minutes** (`SURF_IDLE_MINUTES`, `0` disables).
- Do not call `surf stop` unless the user explicitly asks; `surf done` is safe with concurrent agents and user windows.

## Profiles & Cross-Device Sync

Each profile is a separate Chrome with its own logins, policies (`profile.json`), and daemon. `surf profile` lists them.
Use `--profile <name>` on a command, or place a `.surf` file (`profile=<name>`) in a project directory so every command there uses the right profile automatically. Do not run `surf profile use` unless the user asks.

Once the user links a computer to their Google account (`surf remote connect`), all their computers are one browser: logins, logouts and window tabs sync by themselves. Google's own login (Gmail, YouTube) is the exception: it is per computer. `surf sync` shows the state, `surf sync push` syncs now, `surf sync list` lists signed-in sites. If a result carries a `note: setup not finished` or `ASK THE USER NOW`, tell the user what is missing and offer to open it. Without that link, `surf sync` can use your own store (`SURF_SYNC_*` or `sync.json`).

## Extensions

Each profile can load its own Chrome extensions into the agent's browser. `surf ext` lists them.
- Add one the user names: `surf ext add <absolute folder | .zip | .crx | Chrome Web Store URL or id>`.
- Write your own when a task needs code inside the browser (watch a page, read `chrome.*` APIs,
  inject a content script): `surf ext new "<name>"` creates a starter flagged `agent-made` under
  the profile's `extensions` folder and prints the path. Edit its files, then `surf ext reload`.
  If you write the folder yourself, add it with `surf ext add <folder> --agent-made`.
- Use it: `surf ext call "<name>" "<js>"` runs JS in its background worker and prints the result
  (`surf ext call "<name>" "return await surf.tabs()"`). `surf ext open "<name>"` opens its popup
  in the tab; then `snap` and `click` as on any page.
- `surf ext --agent-made` lists only agent-made ones. `surf ext rm "<name>"` removes one.
Adding the first extension restarts the profile's Chrome once (tabs kept). Ask before adding a
Web Store extension the user did not name.
If Chrome keeps crashing or `open` hangs after adding one, the profile's Chrome-synced extensions
are running too. `surf ext solo` shows the state. Turning it on (`surf ext solo on --yes`) needs
the user's OK and Extensions sync off for that profile, or the switch-off reaches their other computers.

## Commands

    surf open <url> [--snap] [--new]     surf snap [--diff] [--max N] [selector]
    surf find <text>   surf links [filter]   surf text [target]   surf html [target]
    surf screenshot [file] [--full] [--el target] [--scale 0.5]   surf marks
    surf click|hover|check|uncheck|focus <target>   surf fill <target> <text> [--enter]
    surf type [target] <text>   surf press <key>   surf select <target> <option>
    surf upload <target> <file>   surf drag <from> <to>   surf scroll [down|up|bottom|@ref] [px]
    surf wait <ms|target> | --text s | --url glob | --gone target | --idle
    surf eval <js>   surf console   surf network   surf cookies
    surf fedcm [n|dismiss]   answer a "fedcm:" sign-in account chooser (Google One Tap)
    surf back | forward | reload | url | tabs | tab <n> | tab new [url] | tab close [n]
    surf show | hide | handoff start [msg] | handoff wait | status | done [--keep]   surf profile [list|new|use]
    surf fast [off|lite|text]                                       surf act "cmd ;; cmd"   (steps, then one snapshot)
    surf batch "cmd ;; cmd"   (every reply)

Target is a ref (`@e3`) or a selector: `"#id"`, `"text=Sign in"`, `'role=button[name="Sign in"]'`.
Add `--json` for machine output, `--timeout ms` to change an action's wait (default 5000).
Full reference: `surf help`.
<!-- surf:end -->
