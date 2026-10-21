---
name: surf
description: Use surf for any task that needs a web browser. Logged-in sites, filling forms, scraping, checking a web app, reading a page that needs JavaScript, clicking through a flow. Persistent Chrome with saved logins, one short command per call.
---

<!-- surf:start -->
# surf: a persistent, logged-in Chrome

Use `surf` in the shell whenever a task needs a real browser. Chrome stays warm
between calls and keeps its logins, so every command is one quick call.

## Loop

1. `surf open <url> --snap` loads the page and prints it as text. Interactive elements get refs like `@e3`.
2. Act on a ref: `surf click @e3`, `surf fill @e5 "text"`, `surf press Enter`, `surf select @e7 "Option"`.
3. Add `--snap` to an action to get the new page back in the same call.
4. Repeat until done. Run `surf screenshot` only when layout or visuals matter. Then read the printed file path.

## Rules

- Prefer `snap` over screenshots. It costs far fewer tokens and gives you refs.
- Refs go stale after any navigation or big page change. On "ref is gone", run `surf snap` and use the new refs.
- To read an article or long page, use `surf text`, not `snap`.
- Known sequence of steps? One call: `surf batch "open x.com ;; fill @e1 hi ;; click @e2 --snap"`. Add `--continue` to keep going past an error.
- Commands run one at a time per session. Do not start two in parallel.
- Use `surf wait --text "Done"` or `--url "**/dashboard"` instead of fixed sleeps.
- For tabs, use `surf tabs` and `surf tab <n>`. `surf open <url> --new` opens a new one.
- You do not need to start or stop anything. The first command starts Chrome.

## Login walls

Never ask for a password and never type one.

1. Tell the user: "Run `surf show`, sign in to the site in the window that opens, then tell me when you are done."
2. Wait for them. Then `surf hide` (or they close the window) and carry on. The login persists.
3. A CAPTCHA or two-factor prompt needs the user the same way.

## Commands

    surf open <url> [--snap] [--new] [--wait load|networkidle]
    surf snap [--max N]            page as text with @refs
    surf text [target]             readable text, no refs
    surf html [target] [--out f]   outer HTML
    surf screenshot [file] [--full] [--el target] [--jpeg]
    surf click <target> [--double] [--button right]
    surf fill <target> <text> [--enter]
    surf type [target] <text> [--enter]   types into the focused element
    surf press <key>               Enter, Tab, Control+a, ArrowDown
    surf select <target> <option>
    surf check|uncheck|hover <target>
    surf upload <target> <file...>
    surf scroll [down|up|top|bottom|@ref] [px]
    surf wait <ms|target> | --text "..." | --url "**/x" | --load networkidle
    surf eval <js>                 runs in the page, prints the result
    surf back | forward | reload | url | title
    surf tabs | tab <n> | tab new [url] | tab close [n]
    surf show | hide | status | stop
    surf batch "cmd ;; cmd"        or one command per line on stdin

Target is a ref (`@e3`) or a selector: `"#id"`, `"text=Sign in"`, `"role=button[name=Save]"`.
Add `--json` for machine output. `--timeout ms` changes the wait for an action.
Use `--session <name>` for a separate profile, for example a second account.
<!-- surf:end -->
