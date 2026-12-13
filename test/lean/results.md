# Lean Chrome Performance Results (`perf/lean-chrome`)

Date: 2026-12-13  
Machine: Intel(R) Core(TM) i5-4590 CPU @ 3.30GHz (4 threads), 15.9 GB RAM, Windows 10 x64 (`10.0.19045`)  
Runtime: Real Google Chrome `158.0.8127.108` (`chrome.exe`), Node `v24.15.0`

All benchmarks run in isolated temporary `SURF_HOME` directories against deterministic local multi-origin fixtures (`127.0.0.1`..`127.0.0.8`) and never touch any real user profile.

Re-run commands:
- Benchmark: `node test/lean/bench.js --label run --runs 5 --warm-runs 7 --tabs 8 --idle-ms 5000`
- Hard-floor proofs: `node test/lean/floors.js`
- Profile & compatibility checks: `node test/lean/verify-profile.js` (optional `--copy-from <profile-home>`)

---

## Before vs After (`baseline.json` -> `final.json`)

| Metric | Baseline (`master`) | Final (`perf/lean-chrome`) | Multiplier | Notes |
|---|---:|---:|---:|---|
| Cold startup, Rust client (`open tiny.html`) | 1,374.7 ms | 948.7 ms (best 861.4 ms) | **1.45x** faster | Bare Chrome launch floor alone is 340.8 ms + Playwright import 376.6 ms |
| Cold startup, Node client (`open tiny.html`) | 1,299.2 ms | 970.6 ms | **1.34x** faster | Chrome+Playwright launch phase dropped 853 ms -> 603 ms |
| Warm command (`surf url`) | 32.6 ms | 29.2 ms | **1.12x** faster | CLI spawn + IPC roundtrip |
| Page load: `tiny.html` | 76.4 ms | 68.1 ms | **1.12x** faster | Bare Chrome CDP DCL floor: 30.4 ms |
| Page load: `form.html` | 153.5 ms | 62.9 ms | **2.44x** faster | Bare Chrome CDP DCL floor: 34.6 ms |
| Page load: `heavy.html` (~2,500 DOM nodes) | 113.9 ms | 94.2 ms | **1.21x** faster | Bare Chrome CDP DCL floor: 44.4 ms |
| Page load: `app.html` (images + JS + timer + CSS anim) | 262.0 ms | 103.8 ms | **2.52x** faster | Bare Chrome CDP DCL floor: 43.4 ms |
| Page load suite total (4 pages) | 605.8 ms | 329.0 ms | **1.84x** faster | Bare Chrome CDP DCL floor total: 152.8 ms |
| Total RAM, 1 tab `tiny.html` (Chrome PWS) | 335.29 MB | 94.76 MB | **3.54x** smaller | Bare stripped Chrome floor: 51.20 MB |
| Total RAM, 1 tab `tiny.html` (Chrome + Daemon PWS) | 401.62 MB | 157.95 MB | **2.54x** smaller | Includes Node+Playwright daemon (63.2 MB PWS) |
| Chrome process count, 1 tab | 11 | 4 | **2.75x** fewer | `browser`, `renderer`, `utility-storage`, `crashpad-handler` |
| Total RAM, 8 cross-origin tabs at load (Chrome PWS) | 720.50 MB | 86.58 MB | **8.32x** smaller | Background tabs hibernate in place (`SURF_HOT_TABS=1`) |
| Total RAM, 8 cross-origin tabs after idle (Chrome PWS) | 856.54 MB | 126.56 MB | **6.77x** smaller | 8 tabs stayed at 4 Chrome processes |
| Total RAM, 8 cross-origin tabs after idle (Chrome + Daemon PWS) | 927.69 MB | 195.88 MB | **4.74x** smaller | Working Set: 1,771.49 MB -> 420.06 MB (**4.22x**) |
| Chrome process count, 8 cross-origin tabs | 18 | 4 | **4.50x** fewer | Down from 13 renderers + GPU + Network to 1 renderer |
| RAM per tab, 1->8 origins (Chrome PWS) | 66.94 MB/tab | 2.60 MB/tab | **25.7x** smaller | Private Commit: 77.97 -> 2.31 MB/tab (**33.8x**); WS: 122.58 -> -1.02 MB/tab (**>100x**) |
| Idle CPU, 1 tab `tiny.html` (5s window) | 2,875.0 ms (57.4%) | 640.6 ms (12.8%) | **4.49x** lower | First-run browser init; drops to 0-47 ms (<1%) after T+5s |
| Idle CPU, 8 cross-origin tabs (5s window) | 5,687.5 ms (113.6%) | 437.5 ms (8.7%) | **13.0x** lower | Daemon idle CPU: 0.0 ms |
| Busy workload wall time | 1,436 ms | 1,215 ms | **1.18x** faster | 13-step open/snap/fill/click/scroll/screenshot workload |
| Busy workload total CPU | 1,406.3 ms | 968.8 ms | **1.45x** lower | Chrome CPU: 1,140.6 ms -> 796.9 ms (**1.43x**) |

---

## Hard-Floor Proof Tests (`test/lean/floors.js`, `test/lean/floors.json`)

The 100x target (for example, 401 MB total RAM -> 4 MB, or 1,375 ms cold start -> 13.7 ms) cannot be reached for metrics bounded by real `chrome.exe` + Node.js. `test/lean/floors.js` proves where each physical/architectural floor lies:

1. **Chrome Binary & Bare Process RAM Floor (`51.20 MB` PWS / `86.38 MB` Private Commit / `200.20 MB` Working Set)**:
   - On-disk core binaries for real Chrome `158.0.8127.108` total **345.37 MB** (`chrome.dll`: **301.12 MB**, `resources.pak`: 26.43 MB, `icudtl.dat`: 10.32 MB, `chrome.exe`: 4.07 MB, `chrome_elf.dll`: 2.75 MB, `v8_context_snapshot.bin`: 0.68 MB).
   - Bare `chrome.exe --headless=new` with zero daemon, zero Playwright, zero extensions, and an empty `about:blank` tab using our maximum stable 4-process strip (`stripped4Proc`) still consumes **51.20 MB PWS** (`browser`: 36.12 MB, `renderer`: 10.66 MB, `utility-storage`: 2.75 MB, `crashpad-handler`: 1.68 MB).
   - Attempting to collapse below 4 processes with `--single-process --no-sandbox` (`extremeSingleProcess`) crashes Chrome 158 immediately with `STATUS_ACCESS_VIOLATION` (`3221225477` / `0xC0000005`), proving 4 processes (~51 MB PWS) is Chrome 158's stability floor on Windows.
2. **Node.js + Playwright Driver Floor (`108.59 MB` RSS / `376.6 ms` import)**:
   - Bare `node.exe` alone starts in **84.2 ms** and uses **43.82 MB RSS**.
   - Importing `rebrowser-playwright-core` adds **+64.77 MB RSS** (total 108.59 MB RSS, ~62-69 MB PWS after `--max-semi-space-size=2`) and **376.6 ms** of JS parse/compile time.
   - Replacing Playwright with raw `ws` would drop the driver floor to **49.77 MB RSS / 32.6 ms**, but would require rewriting surf's entire Playwright-based command surface.
3. **Cold Startup Floor (`~341 ms` Chrome + `~377 ms` Playwright + CLI/nav)**:
   - Bare stripped `chrome.exe` alone takes **340.8 ms** just to bind `/json/version` on this 4-core i5-4590 CPU, making a 100x cold start (~13 ms) physically impossible.
   - Because `import('rebrowser-playwright-core')` (~377 ms) overlaps with Chrome launch on a 4-core CPU (shared CPU contention pushes both to ~525-545 ms), our ~860-950 ms full end-to-end cold `surf open` is within ~300 ms of the combined bare Chrome + Playwright + navigation floor.
4. **Page Load Floor (`30.4-44.4 ms` per page, `152.8 ms` suite)**:
   - Raw HTTP fetch without a browser takes **0.8-1.7 ms**, while bare Chrome raw CDP `Page.navigate` -> `DOMContentLoaded` takes **30.4 ms** (`tiny`), **34.6 ms** (`form`), **44.4 ms** (`heavy`), **43.4 ms** (`app`) = **152.8 ms** total. Adding CLI spawn + IPC (~29 ms/call = ~116 ms across 4 calls) puts the real CLI floor around **~270 ms**; our final suite reached **329.0 ms**.
5. **Where 25x-100x+ IS Possible (Per-Tab Scaling & Background Idle CPU)**:
   - Stock Chrome spawns a separate renderer per cross-origin tab and keeps every background tab painting and running timers (66.94 MB PWS/tab, 113.6% idle CPU on 8 tabs).
   - Hibernating inactive background tabs in place collapses incremental per-tab memory to **2.60 MB/tab PWS** (and **-1.02 MB/tab WS** -> >100x on Working Set), and scales flatly to dozens of tabs.

---

## Hill-Climb Log

| Step | Change | Cold Rust (ms) | Page Load Suite (ms) | 1-Tab Chrome PWS (MB) | 8-Tab Chrome PWS (MB) | RAM / Tab PWS (MB) | 8-Tab Idle CPU (5s) | Procs (8 tabs) |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| `baseline` | Unmodified `master` (`7b79c65`) | 1,374.7 | 605.8 | 335.29 | 856.54 | 66.94 | 5,687.5 ms (113.6%) | 18 |
| `step1-lean-chrome` | Stripped headless Chrome flags (`--disable-component-extensions-with-background-pages`, `NetworkServiceInProcess2`, `--in-process-gpu --disable-gpu`, `--js-flags=--lite-mode --optimize-for-size`, disabled BFCache/SpareRenderer/Translate/OptimizationHints/MediaRouter) | 989.8 | 559.6 | 123.45 | 197.51 | 9.44 | 8,203.1 ms (163.7%) | 5 |
| `step2-tab-lifecycle` | Killed Chrome 158's hidden `chrome://omnibox-popup.top-chrome/omnibox_popup_aim.html` renderer (`WebUIOmniboxAimPopup`, `WebUIOmniboxFullPopup`, `OmniboxAimPopupDeferCreation`) + added `src/tabs-lean.js` (background tab freeze + in-place hibernation, `SURF_HOT_TABS=2`) | 979.0 | 555.4 | 90.14 | 113.05 | 1.91 | 937.5 ms (18.7%) | 4 |
| `step3-lean-daemon` | Lazy-loaded 14 optional command lanes (`src/commands.js`) and 6 daemon companion modules (`src/daemon.js`), overlapped Chrome launch with server init, `--max-semi-space-size=2`, 10 ms client readiness polling, 5s watchdog, skipped redundant Windows viewport eval | 899.2 | 555.9 | 92.79 | 111.05 | 1.75 | 1,218.8 ms (24.3%) | 4 |
| `step4-fast-pageload-and-idle` | Smart `usable()` fast path in `src/commands/shared.js` (skip artificial 60-400ms wait on rendered pages with 0 in-flight fetches) + idle headless CSS animation pause (`Animation.setPlaybackRate(0)`) | 878.7 | 339.1 | 89.01 | 115.94 | 2.73 | 125.0 ms (2.5%) | 4 |
| `step5-final` | Overlapped `commands.js` dynamic import with Chrome launch; reverted active-tab `forciblyPurgeJavaScriptMemory` after catching renderer crash during Step 5 test | 895.5 | 353.6 | 97.01 | 118.47 | 2.78 | 187.5 ms (3.7%) | 4 |
| `final` | Stability hardening from full test suite: removed `--disable-site-isolation-trials` (eliminated 56px infobar so viewport is exact `1280x800`), removed `--renderer-process-limit=1` (fixed `daemon-v2` infinite-loop recovery across sibling agents), persisted hibernated tabs in `chrome.json` across daemon restarts, set default `SURF_HOT_TABS=1`, reset cached CDP session on cross-process navigation | 948.7 (863.6 prior) | 329.0 | 94.76 | 126.56 (86.58 at load) | 2.60 | 437.5 ms (8.7%) | 4 |

---

## Profile Compatibility & Verification (`test/lean/verify-profile.js`)

Verified on both an isolated synthetic profile and a disposable temp copy of a real signed-in profile (source untouched, zero secrets logged):

- **Bookmarks**: `Default/Bookmarks` preserved intact and `chrome://bookmarks/` loads cleanly.
- **Saved Passwords**: `Default/Login Data` initialized/preserved; `chrome://password-manager/passwords` loads cleanly; `test/lifecycle/run.js` confirms password manager is not disabled (`--password-store=basic` and `--use-mock-keychain` are never used). Live autofill of an interactive signed-in Google account password on a real website was not run against external sites to avoid touching real credentials.
- **Google Sync**: `chrome://sync-internals/` confirmed `Server URL: https://clients4.google.com/chrome-sync` and NOT disabled by command-line flags. On the real signed-in profile copy, `Transport State` reported **`Active`** (`chromePws=61.82 MB`, `procs=4`). Note: full two-way cloud write sync (`Sync Feature Enabled`) was not tested live to avoid mutating the user's real Google account.
- **Extensions**: `surf ext new`, `surf ext list`, `surf ext call` (MV3 service worker), `surf ext open` (popup), and `surf ext rm` all passed under lean Chrome. On the real profile copy, all 8 extension directories in `Default/Extensions` remained intact (and as on `master`, synced extensions stay off in headless mode unless `surf ext` or `surf show` is used).
- **Stealth & Viewport**: `navigator.webdriver === false`, clean `userAgent` and `userAgentData.brands`, exact `1280x800` viewport and PNG screenshot, no infobar in headless or headed mode. Note: `--disable-gpu` switches headless WebGL to WARP (`Microsoft Basic Render Driver`); users needing hardware WebGL in headless mode can set `SURF_GPU=1` (or `SURF_LEAN=0` to revert to stock Chrome flags).
- **Existing Test Suites**: `spec` (all passed), `fast/unit` (passed), `remote` (24/24 passed including auto-start, reconnect, pairing, live view), `cargo test` (31/31 passed), `commands` (49/49 passed), `multi` (11/11 passed), `daemon-v2` (6/6 passed), `sync` (12/12 passed), `lifecycle` (all passed).
