---
name: surf
description: Use surf for any task that needs a web browser. Logged-in sites, filling forms, sign-ups, scraping, checking a web app, reading a page that needs JavaScript, clicking through a flow. Persistent Chrome with the user's saved logins, one short shell command per call.
---

<!-- surf:start -->
# surf: a persistent, logged-in Chrome

Use `surf` in the shell whenever a task needs a real browser. Chrome stays warm between
calls and keeps the user's logins. The first command starts it; never start or stop it yourself.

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
- Known steps go in one call: `surf batch "fill @e1 a@b.co ;; fill @e2 pw ;; click @e3 --diff"`.
- Wait on conditions, not sleeps: `surf wait --text "Done"`, `--url "**/dashboard"`, `--gone @e4`.
- Tabs count from 1: `surf tabs`, `surf tab 2`.
- Dialogs are accepted for you and reported. Downloads are saved and their path printed.
- Heavy ad pages: `surf fast lite` blocks ads and trackers (never login or payment hosts).

## When unsure, ask

If you are not sure you should do something (submit a form, buy, send a message, delete,
accept terms, pick between two similar options), stop and ask the user one question they can
answer yes or no, as a full sentence. Example: "Should I place the order for $24.99 on Amazon?"
Wait for the answer before acting.

## Logins, CAPTCHAs, 2FA

Never ask for a password and never type one the user did not give you for this task.

- Not signed in: tell the user "Run `surf show`, sign in in the window that opens, then close it."
  `show` is a plain Chrome with no automation, so Google and other strict sites accept it.
  Your commands are refused until the window is closed. Then carry on; the login persists.
- CAPTCHA, verification code, email link, "verify you are human" mid-flow (surf prints a
  `hint:` line when it sees one): run `surf handoff "what the person should do" --url "**/next-page"`.
  It shows the page to the person, waits until they finish, then hands it back to you.
  Give the shell call a long timeout (up to 10 min) or run it in the background.

## Several agents at once

Set `SURF_AGENT` to a unique name (or pass `--agent <name>`), e.g. `SURF_AGENT=research surf open x.com`.
Each name gets its own tabs, so parallel agents can share one logged-in profile without switching
each other's page. Without a name, all callers share one current tab: run one command at a time.

## Profiles

Each profile is a separate Chrome with its own logins. `surf profile` lists them.
Use `--profile <name>` on a command to pick one (e.g. a second account). Do not run
`surf profile use` unless the user asks: it changes the default for every agent.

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
    surf show | hide | handoff [msg] | status      surf profile [list|new|use]
    surf batch "cmd ;; cmd"

Target is a ref (`@e3`) or a selector: `"#id"`, `"text=Sign in"`, `'role=button[name="Sign in"]'`.
Add `--json` for machine output, `--timeout ms` to change an action's wait (default 5000).
Full reference: `surf help`.
<!-- surf:end -->
