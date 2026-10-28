---
name: surf-advancements
description: What made surf fast and accepted by real sites, and how each was found (2026-10-22)
metadata:
  type: project
---

Each line: the change, how it was found, the measured effect.

- **Rust client** (`client/`, `bin/surf.exe`). Found by timing: Node boot was most of a warm call. Warm call 167ms to 12ms.
- **One request per warm call** (`src/client.js`). Health probe only after a refused connection. Cut a round trip and the fetch import.
- **Fixed free debug port, no webdriver patch** (`src/browser.js`). Research agent read MDN: `--remote-debugging-port=0` sets `navigator.webdriver` true. Fixed port keeps it false with the native getter. Google then accepted the automated browser for OAuth (GitHub and Claude account chooser and consent).
- **Per-page CDP user-agent override with full client hints**. Research agent's A/B: Reddit wall 0/30 to 16/16. Confirmed on a5harib: Reddit and Amazon search work.
- **Agent Chrome without extensions** (`--disable-extensions`). Found by running Chrome by hand with logging on the synced a5harib profile: headless exited about 4s after start with extensions on, stayed up with them off.
- **Session cookies survive restarts**. Sign-up agent found Chrome drops them after a clean exit; marking the last run as crashed keeps them, and `--hide-crash-restore-bubble` hides the prompt. Verified with an httpbin session cookie across a full restart.
- **Person mode for `surf show`**. Plain Chrome with no debug port, so strict sign-in pages see a normal browser.
- **Fast actions** (`src/fastact.js`). Perf agent profiled each step: Playwright stability check about 30ms, settle 63ms. Direct CDP click and `Input.insertText`, event-driven settle. Click 109 to 39ms daemon time, fill 93 to 12ms.
- **Fast mode** (`surf fast lite`). CDP `Network.setBlockedURLs`, so blocked requests never reach Node. Ad-heavy pages about half the bytes.
- **Taskbar in headless --screen-info** (`workAreaBottom=40`). Stealth A/B (test/stealth/results.md): CreepJS like-headless 31% to 25%, same as a real window. Headed off-screen was tried as the default and lost: Reddit walled it 2/2, headless passed 8/8.
- **UA override survives daemon restart**. Reattach used to drop the client-hint override.
- **Several agents per profile** (`src/multi.js`, `SURF_AGENT`). Each id gets its own tabs and lane; globals refused while another agent is busy. Found by agents switching each other's tab on a shared profile. On a5h-multi, Gmail + GitHub + Google search: 3.6s per round in parallel vs 8.5s serial, 0 wrong-page reads in 30.
- **SURF_OFFSCREEN=1 for tests**. User disliked windows popping up; every test sets it.

- **Custom extensions per profile** (`src/extensions.js`, `surf ext`). Found by A/B on Chrome 156: `--load-extension` and `--disable-extensions-except` are dead; CDP `Extensions.loadUnpacked` with `--enable-unsafe-extension-debugging` works but must be redone every launch and is blocked by `--disable-extensions`. `ext new` makes agent-made extensions, `ext call` runs JS in their worker. Details in docs/extensions.md.
- **`surf ext solo`** (`src/guard`). Found when a5harib got Chrome sync: with extensions on, 7 synced extensions (VeePN proxy, Claude, ...) crashed or hung headless Chrome every 1-2 min, and each crash restore doubled the tabs (up to 40). The guard extension switches them off via chrome.management; needs Extensions sync off for the profile or the switch-off syncs to the person's other computers. A full IG + X + YouTube collection run after that: 0 crashes.
- **Installer sets SURF_DAEMON** (2026-10-28). The surf.exe copy in ~/.local/bin has no src/ beside it and fell back to the build machine's path (C:/Users/WorkHorizon/...), so every daemon command failed on a new PC.

Still open (see `test/qa/round2.md`): Claude.ai Google sign-in never completes (likely FedCM), Amazon add-to-cart checkpoint, Gmail SPA stale views.

Related: [[github-login]]
