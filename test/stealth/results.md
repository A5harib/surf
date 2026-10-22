# Stealth results (2026-10-23)

Chrome 155.0.8059.85, Windows 10, fresh temp profiles, one home network in Pakistan.
`node test/stealth/run.js --modes a,b,c`, then `node test/stealth/summarize.js out/r1.json ...`.

Every mode uses what `src/browser.js` already does: a fixed debug port (so `navigator.webdriver`
is false through Chrome's native getter), no init-script patch, and `--disable-extensions`.

- a: surf headless as shipped before this change. `--user-agent`, a per-page CDP UA override with
  full client hints, `--screen-info={1920x1080}`.
- b: headed window parked at -32000,-32000 with the three anti-throttling flags. No UA override,
  because a real window already sends a normal UA and full hints.
- c: a plus cheap fixes: `--lang`, GPU flags, no page evaluate before the first navigation, and in
  run r4 a 40px taskbar in `--screen-info`.

## Pass count per site (runs r1 to r4)

| Site | a headless | b off-screen | c headless + fixes | What counts as a pass |
|---|---|---|---|---|
| bot.sannysoft.com | 2/2 | 1/1 | 2/2 | 0 failed rows |
| BrowserScan | 2/2 | 1/1 | 2/2 | "Normal" |
| CreepJS | 31% like headless, 4/4 | 25%, 2/2 | 31% (r1 to r3), 25% with the taskbar (r4) | lower is better; 25% equals a real headed window |
| nowsecure.nl (Cloudflare) | 3/3 | 2/2 | 3/3 | page content, no challenge |
| Amazon search | 1/3 | 0/2 | 0/3 | results listed. Failures are a bare 503 "Something went wrong" in every mode |
| Amazon product page | 3/3 | 2/2 | 3/3 | `#productTitle` and price |
| Reddit r/programming | 4/4 | 0/2 | 4/4 | posts listed, no "Prove your humanity" |
| Daraz search | 3/3 | 2/2 | 3/3 | 40 product cards |

Run r3 also lost mode b at launch ("no debugging port"). A headed Chrome with a fixed port failed
to answer on that port in 2 of about 8 launches over the day. Headless never did.

## What this says

- Headed off-screen does not beat headless. Reddit walled it every time while headless passed
  every time, and the detector pages scored the two the same. It also brings a taskbar button,
  `pdf` stops working, and launches were flaky. Headless stays the default; no SURF_MODE option.
- The one detector difference was CreepJS. Headless reported a screen with no taskbar
  (`availHeight == height`). `--screen-info={1920x1080 workAreaBottom=40}` fixed it: CreepJS
  then gave headless the same "like headless" hash and score (25%) as the real window. Shipped.
- `--lang`, GPU flags and skipping the evaluate before navigation changed nothing measurable.
  Not shipped. WebGL already reports the real Intel GPU in headless.
- The old v1 runs (in `out/v1/`, not committed) had BrowserScan saying "Robot" in every mode.
  Those used `--remote-debugging-port=0` plus an init-script webdriver patch. With today's fixed
  port and no patch, BrowserScan says "Normal".
- Amazon search 503s are not about the launch mode. They hit all three modes on fresh profiles,
  and the same search worked on the signed-in a5h-walls profile.

## Daraz

Round 2 said the search page never rendered because g.alicdn.com timed out. Today, in all three
modes and on a5h-walls, the page rendered 40 products. Every g.alicdn.com script (the search
bundle `lzd-search-fe/srp-frontend/1.1.35/js/desktop.js`, plus Alibaba's AWSC bot scripts
`et_f.js`, `fireyejs.js`, `pt2.js`) returned 200. curl fetched the 870 KB bundle in about 1s.
No punish or slider page appeared. So the round 2 failure was the network on that day (the
Akamai edge for g.alicdn.com), not bot detection. A longer timeout would not have helped a
timed-out CDN, and the default `open` now works.

## Real profile check (a5h-walls, headless with the taskbar fix)

| Task | Result |
|---|---|
| Google search | 9 results, no "unusual traffic" page |
| YouTube search | 12 results |
| Reddit r/SideProject | posts listed, signed-in user menu, no wall; still fine after a daemon restart |
| Amazon search | 16 results |
| Amazon product page | title and price (PKR 2,284.75) |
| Daraz search | 40 products |
| Gmail inbox | signed in, 20 rows, "Inbox (399)" |

Also fixed: after a daemon restart surf reattached to the running Chrome but no longer sent the
client-hint UA override, so pages lost their full version list. It is set up again on reattach.

Seen but not fixed: on a5h-walls, Chrome's own session restore opens extra tabs a moment after
launch, alongside surf's restored ones. Those tabs begin at the unfitted size (766px tall) and
reach 1280x800 a moment later.
