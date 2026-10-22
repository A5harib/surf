# How surf was built

Source: the Claude Code session "Headless Chromium CLI for agents" (project folder `html/next/five-times`, 2026-10-22). One orchestrating session ran about 15 subagents, each owning separate files, and integrated their work.

## Brief

A CLI that runs Chromium as a persistent, logged-in browser for agents. It had to be faster than computer use, give the agent full page context (text snapshot, HTML, screenshots, scrolling), and open as a normal visible browser when the person needs to sign in.

## Round 1: core, in parallel

- Snapshot engine (`src/snapshot.js`): text snapshot with refs like `@e3`, iframe refs `@f1e2`, shadow DOM, stable refs between snapshots, `diff`, `find`, `links`.
- Actions (`src/commands.js`): click with fallbacks, fill for every input kind, dialogs, downloads, console and network logs, labelled `batch` output. 38 fixture tests.
- Lifecycle (`src/daemon.js`, `src/browser.js`): one daemon per profile behind a lock file, token and Origin checks, reattach after crashes, tab restore, exact 1280x800 viewport. About 70 checks.
- Rust client (`client/`, `bin/surf.exe`): warm call went from 167ms (Node) to 12.6ms. `client/compare.sh` keeps it identical to the Node client.
- MCP server (`src/mcp.js`), labelled screenshots for vision models (`src/vision.js`), fast-load blocking (`src/fast.js`).
- Any-agent layer (`src/agents.js`): `surf setup` writes usage instructions for Claude Code, Gemini/Antigravity, Codex, opencode and Cursor. `surf do` runs a task through `claude -p`, limited to the surf command.
- Benchmarks (`test/bench/`): snapshots used about 9x fewer tokens than agent-browser. Clicks were 3 to 7x slower at first.

## Round 2: real use

- Profiles like Chrome's (`src/profiles.js`): `surf profile new|use|rename|rm`, `--profile`, `surf <name>` opens that profile.
- Google refused sign-in while automation was attached, so `surf show` became plain Chrome with no debugging port. `surf handoff` keeps automation attached for CAPTCHAs and 2FA.
- A fixed debugging port kept `navigator.webdriver` false, and Google then accepted OAuth in the automated browser.
- A per-page user-agent override with full client hints got past the Reddit and Amazon walls.
- Session cookies survive restarts: Chrome is told its last run crashed.
- Fast actions (`src/fastact.js`): direct CDP click and `Input.insertText`, event-driven settle. Click went from 211ms to 71ms, a five-field batch from 783ms to 167ms.
- Installed on PATH with a copy in `~/.local/bin`.

## Real-task QA on the a5harib profile

Passed: Gmail read and draft, Calendar, Docs, Drive, YouTube, Google search, Flights, Maps, GitHub sign-in by saved password, Reddit, Amazon search, httpbin form.
Failed or blocked: Claude.ai Google sign-in (likely FedCM), Amazon add-to-cart checkpoint, Daraz rendering, Gmail full-screen compose refs. 16 bugs are listed in `test/qa/round2.md`.

## Lessons from the session

- Give each subagent its own files. Shared files waited until their owner finished.
- Usage limits stopped agents several times. Their transcripts survived and they resumed with SendMessage.
- Safety checks stopped launches of agents with broad briefs on the real logged-in accounts. Narrow, read-only briefs went through.
- Measured lessons for agents using surf are in `.claude/memory/surf-usage-lessons.md`.
