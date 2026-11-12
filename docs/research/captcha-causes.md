# Why Indeed challenges surf but not a plain Chrome window

Research date: 2026-11-12. Setup studied: surf's headless Chrome 155 on Windows 10, launched by `src/browser.js` and attached with playwright-core 1.64.1 `connectOverCDP`. Claims carry a source URL. "Unconfirmed" means no source tested it, or sources disagree.

## Most likely causes, ranked

1. CDP `Runtime.enable` sent by Playwright on every frame, OOPIF and worker. Confidence: medium-high. The old `Error.stack` getter probe died in Chrome 137/138, but a replacement that works on current Chrome shipped in an open-source fingerprinter in November 2026, and Scrapfly saw a `Error.prototype.name` getter fire under `Runtime.enable` on Chrome 152. The only report on Indeed apply in particular says a normal window passed while the debug-port, Playwright-attached browser was stopped. That matches this setup: same profile, only the attachment differs.
2. Client hints missing in cross-origin iframes and workers. Confidence: medium. surf sets the full UA override on the top page only (`src/browser.js:406`). Turnstile (challenges.cloudflare.com) and reCAPTCHA (google.com) run in cross-origin out-of-process iframes. Those targets only get the `--user-agent` flag, which blanks the high-entropy hints and, per one report, drops `Sec-CH-UA*` headers. A real Chrome never sends empty values there. surf already measured reCAPTCHA reacting to this on Reddit (0/30 to 16/16 once the page got hints).
3. `--headless=new` itself. Confidence: medium. Vendor write-ups say headful loads Cloudflare-protected sites where headless fails, and canvas hashes still differ between headless and headed. surf's own runs pass nowsecure.nl headless, but that site uses a low Cloudflare setting; Indeed's is stricter (Indeed returned 403 to every request from patched Selenium in one test).
4. Synthetic input on the apply form. Confidence: medium for reCAPTCHA, low for Cloudflare. surf fills with `Input.insertText`, which produces no keydown/keyup events, and clicks with one `mouseMoved` straight onto the target with no trail and no delay (`src/fastact.js:171-192`). reCAPTCHA v3/Enterprise scores behaviour across the page. The greyed Submit and the silent drop fit a low score. The "Additional Verification Required" escalation after that is likely risk accumulated on the account or IP (inference, unconfirmed).
5. Smaller differences. Confidence: low. `--disable-extensions` (a real profile usually has some), Playwright's `__playwright__binding__` and utility world, and localhost debug-port scanning. Chrome 147+ puts WebSocket connections to loopback behind a Local Network Access prompt, which makes port scanning much weaker on Chrome 155.

## Signal table

| Signal | How to test it locally | Known fix | Applies to stock Chrome over CDP? | Source |
|---|---|---|---|---|
| `Runtime.enable` (old `Error.stack` getter) | Log an Error with a `stack` getter, see if it fires | None needed on Chrome 137+ | n/a, dead | https://blog.castle.io/why-a-classic-cdp-bot-detection-signal-suddenly-stopped-working-and-nobody-noticed/ |
| `Runtime.enable` (new: logged error stack formatted, `Error.prepareStackTrace` / `.name` getter) | Run the openfingerprint probe or rebrowser bot-detector in a surf tab vs a plain window | Never send `Runtime.enable`: patchright, rebrowser-patches (`addBinding` or `alwaysIsolated`), nodriver | Yes, the fix is client side, but connectOverCDP is untested by both projects (unconfirmed) | https://github.com/Mokto/openfingerprint/pull/110 , https://scrapfly.io/blog/posts/chrome-cdp-stealth-browser-automation-detection-explained |
| Playwright `Runtime.enable` on OOPIFs, workers, service workers | Read `node_modules/playwright-core/lib/coreBundle.js` lines 39009, 39233, 39640 (verified here) | Same as above | Same as above | local source, playwright-core 1.64.1 |
| `Console.enable` on workers | Same file, line 48045 | patchright disables the Console API | Client side | https://github.com/Kaliiiiiiiiii-Vinyzu/patchright |
| Utility world `__playwright_utility_world__` | `grep UTILITY_WORLD_NAME coreBundle.js` | rebrowser: `REBROWSER_PATCHES_UTILITY_WORLD_NAME` | Client side | https://github.com/rebrowser/rebrowser-patches |
| Main-world binding `__playwright__binding__` (`Runtime.addBinding`) | `typeof window.__playwright__binding__` in a tab; only added when `needsPlaywrightBinding()` | Avoid `exposeBinding`/`exposeFunction` | Yes | local source line 39483 |
| `sourceURL` markers on evaluated code | Throw inside `page.evaluate` and read the stack | rebrowser renames the helper and shifts line numbers | Client side | https://github.com/rebrowser/rebrowser-patches |
| surf's own globals: `window[Symbol.for('surf.state')]`, `surf.q` | `Object.getOwnPropertySymbols(window)` in a tab | Keep state in an isolated world | Yes | `src/fastact.js:28,182` (no source shows vendors check for it; unconfirmed) |
| UA hints empty in OOPIF and workers | Page with a cross-origin iframe, a dedicated, shared and service worker; compare `navigator.userAgentData.getHighEntropyValues([...])` and request `Sec-CH-UA*` headers against the top page | Browser-level `Target.setAutoAttach` with `waitForDebuggerOnStart`, send `Emulation.setUserAgentOverride` with full metadata to every target before it runs | Yes | https://github.com/insodimension/dimension-community/pull/121 |
| `--user-agent` alone blanks high-entropy hints | Same test with no CDP override | Always pair with metadata | Yes | https://github.com/insodimension/dimension-community/pull/121 , https://github.com/busytools/forge/issues/1938 |
| UA-only override drops all hints | n/a for surf (it sends metadata) | Send `userAgentMetadata` | Yes | https://github.com/stablyai/orca/pull/38046 |
| Service worker `navigator.userAgent` still says HeadlessChrome under Playwright's context UA | Read `navigator.userAgent` in a service worker | Per-target override as above (surf's `--user-agent` flag probably covers the string, not the hints; unconfirmed) | Yes | https://github.com/Cube-27/CrawlerAIv2/pull/395 |
| Headless canvas / rendering hash | CreepJS headless score; canvas hash headless vs headed on the same machine | Run headed | Yes (flag choice) | https://thebrowserlayer.com/posts/chromium-headless-mode-differences-between-old-and-new-headless |
| Headless WebGL SwiftShader | `WEBGL_debug_renderer_info` | Real GPU; surf already reports the Intel GPU | Already fine | https://blog.crawlex.net/blog/headless-chrome-detection/ , `test/stealth/results.md` |
| Screen with no taskbar | `screen.availHeight == screen.height` | `--screen-info` with `workAreaBottom` (shipped) | Already fixed | `test/stealth/results.md` |
| CDP mouse `screenX == pageX` | Listen for `click`, compare `screenX` and `clientX` | Fixed in Chromium change 6917162 (Sept 2025, before the M142 branch) | Fixed by Chrome 155 | https://proxyhat.com/blog/how-sites-detect-cdp-automation |
| No coalesced events from CDP input | `e.getCoalescedEvents().length` on pointermove | Reported "largely fixed" | Likely fixed (unconfirmed) | https://proxyhat.com/blog/how-sites-detect-cdp-automation |
| `isTrusted` | Check in listener | CDP input is trusted; JS `element.click()` is not | surf's fast path uses CDP; its "js click" fallback is untrusted | https://zylos.ai/research/cdp-istrusted-research/ |
| No mouse trail, zero dwell, `movementX`, pressure | Log `mousemove` count and timing before `mousedown` | Curved paths with timing (human-like cursor libraries) | Yes | General claim only: https://proxyhat.com/blog/how-sites-detect-cdp-automation (no source tested movementX or pressure; unconfirmed) |
| Typing with `Input.insertText` (no key events) | Log `keydown`/`keyup` on the field while surf fills | `Input.dispatchKeyEvent` per character with jitter | Yes | Behaviour scoring claim: https://www.xjavascript.com/blog/bypassing-captchas-with-headless-chrome-using-puppeteer/ (vendor blog; insertText link to score unconfirmed) |
| Focus / visibility | `document.hasFocus()`, `document.visibilityState` | Playwright already sends `Emulation.setFocusEmulationEnabled` on the main frame | Yes | local source line 39024 |
| Open debug port, localhost scan | n/a | Chrome 147+ gates WebSockets to loopback behind Local Network Access | Mostly closed on 155 | https://blog.octobrowser.net/websockets-based-timing-attacks-how-anti-fraud-systems-scan-your-local-ports , https://groups.google.com/a/chromium.org/g/blink-dev/c/O6GMKt44Ups |
| Request rate | Count requests per minute on indeed.com | Slow down; one IP got 429s after about 30 requests | Yes | https://publish.obsidian.md/twsc-public/Web+Scraping/Articles/cloudflare-bypass-2026 |
| Cross-origin isolation (COOP) blocking challenge iframes | n/a | Camoufox `disable_coop=True` turned 0/3 into 4/4 on Turnstile | Firefox only; Chrome equivalent unconfirmed | https://www.scrapingbee.com/blog/how-to-scrape-with-camoufox-to-bypass-antibot-technology/ |

## Notes on each question

### 1. Runtime.enable on current Chrome

- Two V8 inspector commits from May 2025 stopped side effects when previewing error objects, which killed the `Error.stack` getter probe. https://blog.castle.io/why-a-classic-cdp-bot-detection-signal-suddenly-stopped-working-and-nobody-noticed/
- Crawlex dates the fix to M137 and says the whole preview side-effect family is gone. https://blog.crawlex.net/blog/detecting-cdp-runtime-enable/
- That conflicts with two newer reports. Scrapfly recorded `stackLookupCount:0` but `nameLookupCount:3` under `Runtime.enable` on Chrome 152, and no detection when attached without that domain. https://scrapfly.io/blog/posts/chrome-cdp-stealth-browser-automation-detection-explained
- openfingerprint PR #110 (merged 2026-11-10) detects `Runtime.enable` again because "V8 formats a logged error's stack only while a CDP client has `Runtime.enable` on." It says clients that never call `Runtime.enable` (nodriver, rebrowser-patches, Patchright) are not detected. https://github.com/Mokto/openfingerprint/pull/110
- Whether Cloudflare or reCAPTCHA run this probe is unconfirmed. One vendor blog claims Cloudflare added a CDP-layer probe, with no primary source. https://zerocaptcha.io/blog/cloudflare-turnstile-headless-browser
- Playwright 1.64.1 sends `Runtime.enable` to the page, every OOPIF and every worker, verified in `node_modules/playwright-core/lib/coreBundle.js`. Cloudflare's widget and reCAPTCHA's anchor frame are OOPIFs, so they get it too.

### 2. What the projects fix, and what works with connectOverCDP

- rebrowser-patches. Drop-in `rebrowser-playwright-core`; latest tested Playwright is 1.64.1 with packages `1.64.102`, the same version surf uses. Modes: `addBinding` (default, keeps main-world access, works with iframes and workers), `alwaysIsolated` (loses main world and `exposeFunction`), `enableDisable` (not leak-free). It also renames the utility world and the evaluation helper. Its README only says the webdriver switch must be passed yourself when connecting; it never says the runtime fix works over connect (unconfirmed). Windows patching needs `patch.exe`; `page.pause()` breaks. https://github.com/rebrowser/rebrowser-patches
- patchright. Drop-in for `playwright` (not documented for `playwright-core`). Avoids `Runtime.enable` by running in isolated contexts, disables the Console API, injects init scripts through Playwright routes (which can be timed and can break other route code), and adds `isolatedContext` to evaluate. Docs show only `launch` and `launchPersistentContext`, not `connectOverCDP`. https://github.com/Kaliiiiiiiiii-Vinyzu/patchright-nodejs
- An open question in another project asked exactly whether patchright's leak patches hold over `connectOverCDP`; it closed without an answer. https://github.com/josephfung/curia/issues/2222
- Raw CDP. nodriver-style clients that never enable `Runtime` are listed as undetected by the new probe. https://github.com/Mokto/openfingerprint/pull/110 . For surf this means getting execution context ids from `Page.createIsolatedWorld` or a binding, as rebrowser does. https://blog.crawlex.net/blog/detecting-cdp-runtime-enable/
- Practical read for surf. Because the patches live in the client library and surf already spawns Chrome itself, swapping `playwright-core` for `rebrowser-playwright-core@1.64.102` is the cheapest test. Verify with the openfingerprint probe and https://bot-detector.rebrowser.net in a surf tab before trusting it.
- Client hints fix. Attach at browser level with `Target.setAutoAttach({autoAttach:true, waitForDebuggerOnStart:true, flatten:true})`, send the full `userAgentMetadata` override to every page, OOPIF, dedicated, shared and service worker, then `Runtime.runIfWaitingForDebugger`. Take metadata from the binary's own `getHighEntropyValues`. https://github.com/insodimension/dimension-community/pull/121 . Note: `runIfWaitingForDebugger` alone does not need `Runtime.enable`.

### 3. Headed vs headless

- A 2026 review says vanilla Playwright failed all five vendor-protected sites headless, but headful loaded the Cloudflare, Akamai, DataDome and PerimeterX ones. Vendor source, not reproduced. https://anchorbrowser.io/blog/choosing-headful-over-headless-browsers
- Canvas output differs between old headless, new headless and headed, which gives each a distinct hash. https://thebrowserlayer.com/posts/chromium-headless-mode-differences-between-old-and-new-headless
- SeleniumBase guidance: UC Mode is detectable headless, and Turnstile checkbox clicking is recommended headed or under Xvfb. https://www.webscrapingapi.com/bypass-cloudflare-with-selenium , https://github.com/seleniumbase/SeleniumBase/discussions/2885
- Counter-evidence: a Camoufox test passed Turnstile 4/4 headless once COOP was off, and 0/3 in both modes without it. https://www.scrapingbee.com/blog/how-to-scrape-with-camoufox-to-bypass-antibot-technology/ . surf's own runs: off-screen headed did no better than headless, and Reddit walled it 2/2 (`test/stealth/results.md`).
- No source gives measured reCAPTCHA v3/Enterprise scores for headed vs headless Chrome. CloakBrowser claims default Playwright scores 0.1 to 0.3 (vendor). https://github.com/CloakHQ/CloakBrowser/blob/main/examples/recaptcha_score.py
- Hidden headed window on Windows. Minimized windows count as hidden: `document.hidden` is true and `requestAnimationFrame` pauses. https://developer.mozilla.org/en-US/docs/Web/API/Page_Visibility_API . The usual flags `--disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-timer-throttling` keep it rendering. https://github.com/anthropics/claude-code/issues/84684 . They do not change `visibilityState` for a minimized window (unconfirmed).
- Off-screen `--window-position=-32000,-32000` is what surf's `SURF_OFFSCREEN` uses. Downsides measured locally: a taskbar button, `pdf` stops working, and 2 of about 8 headed launches never answered on the debug port (`test/stealth/results.md`).
- Another Windows virtual desktop: no source found on whether Chrome's native occlusion tracker treats it as occluded (unconfirmed).

### 4. Indeed and smartapply

- One scraping test names Cloudflare Turnstile on Indeed, saw patched Selenium blocked on 100% of requests even with `--headless=new`, and hit 429 rate limits after about 30 requests from one clean residential IP. Camoufox passed by visiting the homepage first. https://publish.obsidian.md/twsc-public/Web+Scraping/Articles/cloudflare-bypass-2026
- JobPilot (an Indeed auto-apply project, October 2026): "Apply now works in that same normal window, with the debug port closed", one smartapply application reached "Your application has been submitted", and "the worker's driven browser still stops on the check". Its conclusion: "Applying while Playwright is attached is still unsolved." https://github.com/maazbin/jobpilot/issues/1246
- JobPilot's Indeed path file sets `drive: normal_window`, `port9222: closed`, and stops on "Additional Verification Required". https://github.com/maazbin/jobpilot/blob/main/docs/paths/indeed/path.md
- The smartapply review step puts "Submit your application" in a child iframe and gates it behind reCAPTCHA; in two good runs it "stayed invisible". The project chose to pause for a human instead of solving. https://github.com/maazbin/jobpilot/pull/1478
- Whether Indeed uses reCAPTCHA Enterprise vs v3 is not stated in any source found (the owner's report of Enterprise is not contradicted). No source gives Indeed's per-account application rate limit (unconfirmed).
- Indeed's terms bar automated access without written permission, per a quoted clause in a scraping guide; not checked against Indeed's current terms. https://www.piloterr.com/blog/how-to-scrape-indeed

### 5. Clicking the checkbox with CDP input

- Turnstile's checkbox sits in a cross-origin OOPIF behind a closed shadow root. Clicking it from the top page's coordinates failed until the client attached to the OOPIF target and clicked in its own viewport; then it passed 4/4 on Cloudflare's forced-interactive test sitekey. A `mouseMoved` before press "does not hurt". Test page only, not a live site, headed or headless not stated. https://github.com/awtoau/awto-playwrong/issues/45
- zendriver's `verify_cf()` silently never clicked because its lookup was scoped to the shadow host; fixed in PR #271, verified on one live site. https://github.com/cdpdriver/zendriver/issues/270
- SeleniumBase reports the older `uc_click()` no longer works on Turnstile; the PyAutoGUI method (real OS input) needs a visible display. https://github.com/seleniumbase/SeleniumBase/discussions/2885 , https://github.com/seleniumbase/SeleniumBase/issues/2865
- stealth-chrome-devtools-mcp clicks Turnstile, reCAPTCHA v2 and hCaptcha by dispatching `mouseMoved`, `mousePressed`, `mouseReleased` at the checkbox offset with ±3px jitter. Tested only with provider test keys. https://github.com/DevinoSolutions/stealth-chrome-devtools-mcp/pull/393
- No source shows a live reCAPTCHA v2 checkbox passing from CDP clicks in an unflagged browser (unconfirmed). The consistent pattern in the sources: a click passes only when the browser already scores clean; it does not rescue a flagged one.

## What to try first, in order

1. Run the openfingerprint `Runtime.enable` probe and bot-detector.rebrowser.net in a surf tab. If it flags, swap to `rebrowser-playwright-core@1.64.102` and re-run both.
2. Add the cross-origin iframe and worker client-hint test page; if hints come back empty, move the UA override to browser-level auto-attach on every target.
3. For Indeed apply, compare three runs on the same profile: surf headless, surf `visible` with Playwright attached, and `person` mode. If only `person` passes, the cause is the attachment (1 or 2), not headless.
4. Fill smartapply fields with per-key `Input.dispatchKeyEvent` and add a short mouse path before clicks, then check whether Submit stays enabled.
