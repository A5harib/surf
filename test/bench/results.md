# surf benchmark results

Date: 2026-10-22
Machine: Intel(R) Core(TM) i5-4590 CPU @ 3.30GHz, 4 threads, 15.9 GB RAM, Windows_NT 10.0.19045 x64
Chrome: 155.0.8059.85 (same binary for every tool). Node: v24.15.0.
Tools: surf (node) (surf-cli 0.1.0); surf (rust) (bin/surf.exe built 2026-10-21 21:21); agent-browser (agent-browser 0.29.1); cold Playwright (playwright-core 1.64.1).
Runs: 15 per warm task, 7 per cold task and for cold Playwright; flows are capped at 10. Cells are median / p90 in milliseconds.

## How it was measured

- Each number is wall time from spawning the CLI process to its exit, which is what an agent waits for. Setup calls (stop, open before a click) are not timed.
- Tasks with several calls (5a, 7a) report the sum of the timed calls. Between-call time in a real agent loop is not counted.
- Fixtures are served from a local node:http server (random port, no-store). Page: `form.html` (5 fields, a button that does not navigate, filler text), `index.html` (tiny), `heavy.html` (generated, 2696 elements, 93 KB).
- Targets are CSS selectors (`#name`), so no tool pays for a ref lookup. agent-browser is called through its native binary, not the npm shim.
- "cold Playwright" launches a fresh headless Chrome with playwright-core for every step, loads the page, does one action and closes. State does not survive a step, so its fill and flow rows measure cost only, not a working form submit.
- Task 1 stops the daemon before every run, so it includes daemon start and Chrome launch. Everything else runs against a warm browser.
- The machine was shared with other work while this ran, so treat differences under 10 percent as noise.

## Timing

| Task | surf (node) | surf (rust) | agent-browser | cold Playwright |
|---|---|---|---|---|
| 1. Cold start to first page (example.com) | 1,773 / 2,445 | 1,585 / 2,349 | 1,225 / 1,649 | 7,865 / 18,776 |
| 1b. Cold start to first page (local fixture) | 1,505 / 1,936 (1 failed) | 1,420 / 5,447 (1 failed) | 1,097 / 1,864 | 1,930 / 5,368 |
| 2. Warm navigate (local fixture) | 246 / 743 | 97 / 144 | 106 / 157 | 2,008 / 5,713 |
| 3a. Snapshot, heavy fixture (2696 elements) | 261 / 333 | 118 / 151 | 435 / 749 | 2,701 / 5,493 |
| 3c. Snapshot, en.wikipedia.org/wiki/Web_browser | 536 / 692 | 213 / 477 | 428 / 536 | 8,590 / 13,057 |
| 4. Click, no navigation | 479 / 871 | 389 / 657 | 103 / 183 | 5,171 / 29,700 |
| 5a. Fill 5 fields and submit, 6 separate calls | 2,129 / 2,972 | 1,287 / 1,630 (1 failed) | 682 / 1,122 | 25,708 / 93,528 |
| 5b. Fill 5 fields and submit, one batch call | 1,044 / 1,375 | 937 / 1,580 | 126 / 441 | n/a |
| 6. Screenshot, viewport | 225 / 266 | 102 / 136 | 114 / 149 | 1,971 / 2,641 |
| 7a. 10-step flow, 10 separate calls (browser already warm) | 2,363 / 3,090 | 1,241 / 1,527 | 962 / 1,314 | 16,736 / 21,590 |
| 7b. 10-step flow, one batch call (browser already warm) | 948 / 969 | 834 / 1,338 | 428 / 461 | n/a |
| 3b. surf snap --max 1000000 (heavy fixture) | 236 / 474 |  |  |  |
| 3b. agent-browser snapshot -i (heavy fixture) |  |  | 461 / 598 |  |

## Snapshot size

Characters on stdout and approximate tokens (chars / 4). For cold Playwright the snapshot is `locator("body").ariaSnapshot()`.

| Page / command | Chars | Approx tokens | Note |
|---|---|---|---|
| surf (node), heavy fixture (2696 elements) | 15,240 | 3,810 | truncated by default cap (15000 chars) |
| surf (rust), heavy fixture (2696 elements) | 15,240 | 3,810 | truncated by default cap (15000 chars) |
| agent-browser, heavy fixture (2696 elements) | 139,385 | 34,846 |  |
| cold Playwright, heavy fixture (2696 elements) | 121,540 | 30,385 |  |
| surf (node), en.wikipedia.org/wiki/Web_browser | 12,997 | 3,249 |  |
| surf (rust), en.wikipedia.org/wiki/Web_browser | 12,997 | 3,249 |  |
| agent-browser, en.wikipedia.org/wiki/Web_browser | 87,766 | 21,942 |  |
| cold Playwright, en.wikipedia.org/wiki/Web_browser | 74,708 | 18,677 |  |
| surf snap --max 1000000, heavy fixture | 61,881 | 15,470 | |
| agent-browser snapshot -i, heavy fixture | 51,241 | 12,810 | |

## Flow step medians (7a), ms

| Step | surf (node) | surf (rust) | agent-browser | cold Playwright |
|---|---|---|---|---|
| 1. open | 188 | 79 | 80 | 1,362 |
| 2. snap | 170 | 44 | 51 | 1,388 |
| 3. fill 1 | 272 | 162 | 48 | 1,590 |
| 4. fill 2 | 219 | 111 | 46 | 1,432 |
| 5. fill 3 | 218 | 113 | 43 | 1,474 |
| 6. click | 249 | 130 | 47 | 1,662 |
| 7. wait 200ms | 360 | 239 | 255 | 1,594 |
| 8. snap | 147 | 41 | 59 | 1,585 |
| 9. scroll | 219 | 117 | 43 | 1,540 |
| 10. screenshot | 217 | 100 | 108 | 1,628 |

## Context cost versus computer use (estimate)

This section is an estimate, not a measurement. A computer-use agent looks at a screenshot to decide each step. A 1280x800 PNG costs roughly 1,300 to 1,600 image tokens for Claude (about 1,450 used here). A text agent reads the snapshot or the short reply instead.

| Case | Computer use (screenshot per step) | Text snapshot tools (measured chars / 4) |
|---|---|---|
| One look at the heavy fixture | 1,300 to 1,600 | surf (node): 3,810; surf (rust): 3,810; agent-browser: 34,846 |
| One look at Wikipedia (Web browser) | 1,300 to 1,600 | surf (node): 3,249; surf (rust): 3,249; agent-browser: 21,942 |
| 10-step flow (7a), all output read | 13,000 to 16,000 (10 screenshots) | surf (node): 3,655; surf (rust): 3,655; agent-browser: 4,458 |

Reading the table: a screenshot has a flat cost no matter how complex the page is, but it carries no element handles, so each click still needs coordinates guessed from pixels, and text in the image is read by vision. A snapshot costs more on a dense page and much less on a simple one, and it is exact text. Note that the default surf snapshot is capped at 15,000 characters (about 3,750 tokens), so on a large page it trades completeness for a bounded cost, while an uncapped snapshot of the same page can cost several times a screenshot. The flow row counts everything the text tools printed during the 10 steps, including both snapshots; the final screenshot step prints only a file path.

## Failed runs

- 1b. Cold start to first page (local fixture) / surf (node): 1 failed run(s). exit 1 error: daemon did not start within 15s, see C:\Users\WORKHO~1\AppData\
- 1b. Cold start to first page (local fixture) / surf (rust): 1 failed run(s). exit 1 error: daemon did not start within 15s, see C:\Users\WORKHO~1\AppData\
- 5a. Fill 5 fields and submit, 6 separate calls / surf (rust): 1 failed run(s). submit landed on http://127.0.0.1:50964/thanks.html?name=&email=&phone=&compa
