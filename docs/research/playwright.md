# Playwright in surf: cost, needs and options

Research on playwright-core 1.64.1 as surf uses it (connectOverCDP to a system Chrome). Date: 2026-10-26.

## Method and evidence

- Static: playwright-core 1.64.1 ships one esbuild bundle, `node_modules/playwright-core/lib/coreBundle.js` (78k lines). The `lib/server/...` folders hold only assets. Each source module is marked in the bundle with a `// packages/playwright-core/src/server/...` comment, so the line numbers below point into `coreBundle.js`. REA (`rea-agents@6.5.0 analyze-javascript-application`, CLI fallback because no REA MCP tools were registered) recovered 465 modules from the bundle. Its evidence ID is `ev_c6a5d5ce8c61a2b412ff59f90ee62ff4326a2f8b5be6b994cca97e1cb812525b`. REA parsed the bundle as inert text and executed nothing. The injected scripts are string literals in the bundle (line 20944, `injectedScriptSource.ts`, 328 KB once unescaped; line 20584, `utilityScriptSource.ts`, 13 KB).
- Runtime: the scripts in the scratchpad (`...\scratchpad\pw\bench.mjs`, `parse.mjs`, `connect.mjs`, `snapcmp.mjs`) launch their own headless Chrome 156 with a temp profile. Each run counts every CDP message with `DEBUG=pw:protocol` and times Playwright calls against a raw WebSocket CDP client. The test page has 60 rows of buttons, a same-origin iframe and a cross-origin (OOPIF) iframe. Windows 10, Node 24.15. Each figure is the median of 5 to 20 calls from one run. Run-to-run noise is about plus or minus 30%, so read the ratios, not the exact milliseconds.
- Not measured: real sites, the surf daemon itself, headed mode.

## 1. What surf's Playwright layer costs

### connectOverCDP

`CRBrowser.connect` (crBrowser.ts, line ~39757) sends `Browser.getVersion`, then `Target.setAutoAttach {autoAttach, waitForDebuggerOnStart: true, flatten: true}` on the browser session. `CRBrowserContext.initialize` sends `Browser.setDownloadBehavior allowAndName` into a Playwright temp folder. Every existing page, OOPIF, worker and extension background page then gets attached. Each page target runs `FrameSession._initialize` (crPage.ts, line ~38965), which sends in parallel:

- `Page.enable`, `Page.getFrameTree`, `Log.enable`, `Page.setLifecycleEventsEnabled`, `Runtime.enable`
- `Page.addScriptToEvaluateOnNewDocument` (empty source, utility world name) plus `Page.createIsolatedWorld` per frame. This is the utility world where the injected script lives.
- `Network.enable`, plus the interception, offline and extra-header state, from `CRNetworkManager.addSession` (line ~37380)
- `Target.setAutoAttach` on the page session, which picks up OOPIFs and workers
- `Emulation.setFocusEmulationEnabled`, `Page.setFontFamilies` (headless), `Emulation.setEmulatedMedia`, the viewport and the file chooser interception state
- `Inspector.enable` while connecting, then `Runtime.runIfWaitingForDebugger`

Measured: one tab took 26 CDP sends, 11 events and about 50 to 210 ms (the first connect also attaches extension pages). With 20 tabs the first connect took 2.2 s, and later connects took 130 to 220 ms. surf pays this once per daemon start and again after `show`, `hide` and `handoff`.

The same roughly 13 to 15 command init runs for every new target. That includes each `newPage` (96 ms with create and close), each popup, and every cross-origin iframe on every navigation. Because of `waitForDebuggerOnStart: true`, a popup or OOPIF stays paused until Playwright finishes its init.

### Per call (headless, local page)

| Call | CDP sends per call | Median | Raw CDP equivalent |
|---|---|---|---|
| `page.evaluate(() => 1)` | 1 `Runtime.callFunctionOn` | 1.6 ms | `Runtime.evaluate` 0.7 ms |
| `locator.click()` | 17: 8 `callFunctionOn`, 3 `releaseObject`, `DOM.scrollIntoViewIfNeeded`, `DOM.getContentQuads`, 3 `Input.dispatchMouseEvent`, `Page.enable` | 46 ms (first 71 ms) | evaluate plus 3 mouse events: 2.1 ms |
| `locator.click({noWaitAfter})` | 17 | 34 ms | |
| `elementHandle.click()` | 24 (adds `DOM.describeNode` and `DOM.resolveNode` x3) | 51 ms | |
| `page.locator('aria-ref=eN').click()` | 17 | 33 ms | |
| surf fastact shape (1 evaluate plus 3 mouse events) | 4 | 4 ms | |
| `locator.fill()` | 8: 5 `callFunctionOn`, 2 `releaseObject`, `Input.insertText` | 11 ms | focus/select plus `Input.insertText`: 2.9 ms |
| `locator.selectOption()` | 7 | 6 ms | |
| `keyboard.press('a')` | 2 `Input.dispatchKeyEvent` | 3 ms | same |
| `page.goto` (domcontentloaded) | 1 `Page.navigate`, plus about 14 for the OOPIF re-attach | 65 ms | `Page.navigate` plus `domContentEventFired`: 35 ms |
| `page.screenshot()` | 12: 9 `callFunctionOn`, `getLayoutMetrics`, `captureScreenshot` | 77 ms | `Page.captureScreenshot`: 55 ms |
| `page.screenshot({fullPage})` | 15 | 122 ms | |
| `page.ariaSnapshot({mode:'ai'})` | 17 | 26 ms | |
| `context.newCDPSession` plus detach | 3 | 3.8 ms | |

Where the click time goes (dom.ts `_retryPointerAction` and `_performPointerAction`, line 21297 on):

1. `performActionPreChecks` (page.ts, line 23808). This waits for any pending main-frame navigation and runs the locator handler checkpoint.
2. The selector resolves in the utility world (`callFunctionOn` on the injected script), then `_markAsTargetElement`.
3. `checkElementStates(['visible','enabled','stable'])`. `InjectedScript._checkElementIsStable` (injected line ~7486) compares `getBoundingClientRect` across requestAnimationFrame ticks. `CRPage.rafCountForStablePosition()` returns 1, so the check spans 2 frames, about 16 to 33 ms. This is the biggest fixed wait.
4. `DOM.scrollIntoViewIfNeeded`, then `_clickablePoint`, which is `DOM.getContentQuads` plus an `innerWidth/innerHeight` evaluate.
5. `_checkFrameIsHitTarget`. For an element inside an iframe this walks every ancestor frame: `frameElement`, `boundingBox`, `describeIFrameStyle` and `expectHitTarget` per level.
6. `setupHitTargetInterceptor` installs capture listeners that check the event really lands on the target.
7. `Mouse.click` (input.ts, line 22660) pipelines move, down and up without awaiting each one.
8. `FrameManager.waitForSignalsCreatedBy` (frames.ts, line 24483) wraps the input. It sends `CRPage.inputActionEpilogue`, which is a `Page.enable` used as a round-trip barrier, waits for any navigation the click requested, then does a `setImmediate`. `noWaitAfter` skips this, which saved about 12 ms.
9. On failure, `_retryAction` retries after `[0, 20, 100, 100, 500]` ms and cycles the scroll alignment through `undefined, end, center, start`.

`fill` (dom.ts `_fill`, line 21538) runs `checkElementStates(['visible','enabled','editable'])`, which has no rAF wait. The injected `fill()` (injected line 7651) then sets the value directly for date, color and range inputs, or selects the text and returns `needsinput`. Playwright follows with `Input.insertText`, or presses `Delete` for an empty value.

`page.screenshot` (screenshotter.ts `_preparePageForScreenshot`, around line 22945) runs a script in every frame to hide the caret, optionally stop animations and wait for `document.fonts.ready`, then restores the page afterwards. surf already skips this by calling `Page.captureScreenshot` directly (`commands.screenshot`, src/commands.js line ~1244).

`page.evaluate` costs about 1 ms more than raw CDP (dispatcher, serializer and utility-script argument handling). For surf's snapshot, text, find and links calls that overhead is noise.

### What surf already bypasses

- `src/fastact.js` covers refs and plain CSS: one `page.evaluate` (resolve, visibility, enabled, animation and hit tests), then 3 pipelined `Input.dispatchMouseEvent` calls or one `Input.insertText` over surf's own session. Measured at 4 ms against 46 ms for `locator.click`. Everything else falls back to `clickEl`, which runs `PROBE`, `el.click`, scroll, force, then a JS click.
- Screenshots go straight to `Page.captureScreenshot`, but `commands.screenshot` and `vision.js` open and detach a fresh `newCDPSession` on every call (about 4 ms plus attach and detach events).
- Fast mode uses `Network.setBlockedURLs` and `Fetch.enable` filtered by resource type, not `route()`.

Each tab carries 4 or 5 CDP sessions: Playwright's own, the UA override (`browser.js #track`, never detached), FedCM (`fedcm.js`), fastact (`Page.enable` again), and `fast.js` when fast mode is on. Every session that enables `Page` gets its own copy of the page events. That is cheap but redundant.

Outside Playwright, surf's own settle windows now cost more than Playwright does on the fast path: `settle` 50 ms quiet, `usable` 60 to 80 ms quiet, `LATE` up to 450 ms for `--snap`, `fast.quiet` 40 ms, and `fast.finish` 20 ms windows.

## 2. What a direct-CDP surf would have to replicate

surf uses these Playwright services: page and popup tracking (`context.on('page')`, `opener()`), frames (`page.frames()`, `childFrames`, `frameElement`, the per-frame `evaluate` in `snapshot.js frameLines`), console, request, response, dialog and download events (`hookPage`), `locator()` with CSS, `text=` and `role=` engines, `getByRole` and `getByText` (`selectOpt`), `waitForURL`, `waitForLoadState`, `waitForFunction`, `setInputFiles` and `filechooser`, `mouse` and `keyboard`, `pdf`, `setViewportSize`, `cookies` and `addCookies`, `bringToFront`, and `newPage`.

A correct replacement needs all of the following:

- Targets and OOPIFs: `Target.setAutoAttach {flatten, waitForDebuggerOnStart}` on the browser and on every page session. Init each session, then `Runtime.runIfWaitingForDebugger`. Map frameId to session, because a cross-origin iframe lives in its own session and its coordinates must be offset by the iframe box (`_getContentQuads` adds `_framePosition`). Same-process child frames come from `Page.getFrameTree`, `frameAttached`, `frameDetached` and `frameNavigated`.
- Execution contexts: track `Runtime.executionContextCreated`, `Destroyed` and `Cleared` with `auxData.frameId` and `isDefault`. Calls made during a navigation fail with "context destroyed" and must retry on the new context. An isolated world (`Page.createIsolatedWorld` plus `addScriptToEvaluateOnNewDocument {worldName}`) keeps surf's state safe from page scripts that overwrite `Map`, `querySelector` or `Symbol`. surf currently runs everything in the main world.
- Navigation waiting: `Page.navigate` returns `loaderId` and `errorText`. Then match `Page.lifecycleEvent` (`DOMContentLoaded`, `load`, needs `setLifecycleEventsEnabled`) to that loader. Same-document navigations arrive as `navigatedWithinDocument` with no loader. A download aborts the navigation (`net::ERR_ABORTED`). Playwright computes `networkidle` as 500 ms with no requests across the whole frame subtree (`_recalculateNetworkIdle`, frames.ts line 24850).
- Dialogs: `Page.javascriptDialogOpening` on every page session, answered with `Page.handleJavaScriptDialog`. An unanswered dialog blocks every `Runtime.evaluate` on that page, so the handler must run before anything else awaits the page.
- Downloads: `Browser.setDownloadBehavior {behavior: 'allowAndName', downloadPath, eventsEnabled: true}`, then `Browser.downloadWillBegin` (guid, suggestedFilename, frameId) and `downloadProgress` until `completed`. The file lands under its guid and must be renamed.
- Popups: `Target.attachedToTarget` for type page with `targetInfo.openerId`, plus `Page.windowOpen` for the URL. surf's own barrier already watches `Target.targetCreated`.
- File upload: `DOM.setFileInputFiles {objectId, files}` on the session that owns the frame. For buttons that open a picker: `Page.setInterceptFileChooserDialog {enabled: true}` and `Page.fileChooserOpened {backendNodeId, mode}`.
- Keyboard: Playwright's `USKeyboardLayout` table (input.ts, line 22310) maps each key name to `keyCode`, `code`, `key`, `text` and `location`. `CRRawKeyboard.keydown` (line ~37157) sends `rawKeyDown` when there is no text and `keyDown` with text otherwise, sets the modifier mask and `isKeypad`, and on macOS adds editing `commands` (`macEditingCommands`). Modifier state has to persist across presses, and `Control+a` style chords need the down and up order.
- Screenshots: `Page.getLayoutMetrics` (`cssContentSize`, `cssVisualViewport`), a `clip` with `scale`, and `captureBeyondViewport` for full page. surf already does this. Element shots need scroll plus rect.
- Selectors: `text=`, `role=`, `:has-text`, `>>` chains and the strictness rules live in the 328 KB injected script. Keeping Playwright for anything that is not a ref or plain CSS is the cheap answer.
- Also: `Network.enable` bookkeeping for request and response pairing (`requestWillBeSent`, `responseReceived`, `loadingFinished`, `loadingFailed`, redirects, the `ExtraInfo` events), console argument previews, `Emulation.setDeviceMetricsOverride` for the viewport, `Page.printToPDF`, `Network.getCookies` and `setCookies`, and `Target.activateTarget` to bring a tab to front.

That is most of crPage.ts, crNetworkManager.ts, frames.ts and input.ts. The gain would be the 400 ms import (already overlapped with Chrome boot in `browser.js pw()`), the per-target init, and about 1 ms per call. surf is a long-lived daemon, so none of these is worth a rewrite.

## 3. How Playwright builds its AI snapshot

- API: `page.ariaSnapshot({mode: 'ai'})` (client line 63551) calls the server `Frame.ariaSnapshot`, then `ariaSnapshotJSONForFrame`. The Playwright MCP `browser_snapshot` uses exactly this (bundle lines 66717, 68363, 77266). Refs resolve through the `aria-ref=e5` selector engine (`page.getByRef(ref)`, line 63431).
- Generation runs in the utility world: injected `ariaSnapshot.ts generateAriaTree` (injected line 4364). `toInternalOptions` for `ai` sets `visibility: 'ariaOrVisible'`, `refs: 'interactable'`, `includeGenericRole`, `renderActive` and `renderCursorPointer`. It walks the DOM, shadow roots, slots and `aria-owns`, adds CSS `::before` and `::after` content, and computes roles and names with the full accname algorithm (`roleUtils.ts getElementAccessibleName`). It records checked, disabled, expanded, level, pressed, selected and invalid, input values, link `/url` and placeholders.
- Refs: `computeAriaRef` gives a ref only to nodes whose box is visible and that receive pointer events (`receivesPointerEvents` walks `pointer-events` up the tree). The ref is cached on the element (`element._ariaRef`) and reused while role and name stay the same. Otherwise a new `e<++lastRef>` is issued from a counter that is global to the frame. Child frames get an `f<seq>` prefix, and `_jumpToAriaRefFrameIfNeeded` routes `f3e7` to frame seq 3. The `aria-ref` engine only resolves against `_lastAriaSnapshotForQuery`, the last snapshot taken in that frame.
- Distilling: `ariaSnapshotDistiller.ts aiPlugins` runs `mergeStringChildren`, `removeNamelessImages`, `removeRedundantNames`, `inlineTextIntoGeneric`, `removeNameRepeatingChild` and `unwrapSingleChildGenerics`.
- Iframes: the server recurses through `aria-ref=<iframeRef> >> internal:control=enter-frame >> body,frameset` for each rendered iframe ref (line ~23437), in parallel.
- Output is YAML-like: `- button "Act 0" [ref=e10]`, `[cursor=pointer]`, `[active]`, `/url:` children.

Measured on a page with N rows (row text, a button and a link), using surf's real `src/snapshot.js` (imported read-only):

| Rows | surf snap (15k cap) | surf snap, no cap | Playwright ai snapshot | CDP `Accessibility.getFullAXTree` |
|---|---|---|---|---|
| 60 | 56 ms, 2.6k chars | 42 ms, 2.6k | 30 ms, 8.7k | 21 ms, 210k |
| 1000 | 53 ms, 15k | 68 ms, 46k | 213 ms, 148k | 413 ms, 3.4M |
| 5000 | 71 ms, 15k | 277 ms, 245k | 1170 ms, 765k | 2262 ms, 17M |

surf's format is about 3 times smaller than Playwright's for the same content and 4 times faster on big pages. Do not switch. The raw AX tree is far too big to use directly.

Ideas worth borrowing:

- Give refs only to elements that receive pointer events (check `pointer-events: none` on the element and its ancestors), the way `computeAriaRef` does. surf hit-tests at click time, not at snap time.
- Reuse a ref only while role and name are unchanged. surf's `WeakMap` keeps an id even when a button turns from "Save" into "Delete", which can mislead an agent that acts on an old line.
- Mark the focused element (`[active]`). Playwright prints it and surf does not appear to.
- Use frame-sequence ref prefixes that survive frame reordering. surf numbers frames by their order in the snapshot.
- Put the snapshot engine in an isolated world so page scripts cannot break it or read `window.__surfRefs`. Playwright's utility world gets this for free. surf's `Symbol.for('surf.state')` on `window` can be read and changed by the page.

## 4. Playwright features surf lacks, ranked for agents

I checked `src/help.txt` and grepped `src/` for each feature. Present already: cookies, storage, console, network list, viewport, ad blocking, PDF, upload, dialogs, downloads, tabs, `role=` and `text=` selectors, `getByRole` in select, and waits for text, url, gone and load.

1. Response bodies and mocking: `route()`, `response.body()`, `routeFromHAR`, `recordHar`. `surf network` shows status and time but never the JSON. An agent scraping a single-page app wants the API payload. Cheapest form: a `surf network --body <n>` command using `Network.getResponseBody` on the existing session, plus `--har file`.
2. Permissions and geolocation: `context.grantPermissions`, `setGeolocation`. Notification, location, clipboard and camera prompts have no UI in headless mode and stall flows. `Browser.grantPermissions` and `Emulation.setGeolocationOverride` are one CDP call each.
3. `storageState` save and load: export cookies plus localStorage for one site to a file and load it into another profile or a CI run. surf has `profile new --from`, which copies everything but is not portable.
4. Real device emulation (`devices['iPhone 15']`): UA, `isMobile`, touch, DPR and `hasTouch`. `surf viewport mobile` only resizes, so sites still serve desktop layouts and touch-only menus never appear.
5. `context.request`: HTTP calls that share the browser's cookies (download a CSV or call an API with the logged-in session) without `eval fetch` and its CORS limits.
6. Offline and network throttling (`setOffline`, `Network.emulateNetworkConditions`), for testing web apps.
7. Locale, timezone and color scheme (`locale`, `timezoneId`, `emulateMedia`), for region-specific sites and dark-mode checks.
8. Tracing (`context.tracing` with snapshots and screencast), for debugging a failed agent run after the fact.
9. Clock (`page.clock`), for apps with timers and sessions. Niche.
10. Video recording. Low value next to screenshots.

## 5. Plan: what moves to raw CDP, what stays

Move to raw CDP, or keep raw, on one shared per-page session:

1. Extend click and fill (already in fastact) to frame refs (`@f1e3`). Run `PRE` in the frame's context, add the iframe offset (or use the OOPIF session) and dispatch on the owning session. Today every frame ref takes the 17 to 24 call Playwright path (about 46 ms or more, plus `_checkFrameIsHitTarget` per level).
2. Move dblclick, right click and hover to fastact. They are the same evaluate plus `Input.dispatchMouseEvent` with `clickCount: 2`, `button: 'right'`, or move only. Today dblclick and right click go through `clickEl`, which runs `PROBE` and then `el.click` (24 calls, about 50 ms), and hover uses `elementHandle.hover`, which runs the same rAF stability check.
3. Make `check` and `uncheck` a fastact click plus one evaluate that reads `checked` afterwards.
4. Reuse one CDP session per page for screenshots and `vision.js` instead of `newCDPSession` plus `detach` on each call. Fold the UA override and FedCM into the fastact session so each tab carries 2 sessions instead of 4 or 5.
5. Add `surf network --body` through `Network.getResponseBody`, and permissions through `Browser.grantPermissions`. Both are new and raw from the start.

Keep on Playwright:

- connectOverCDP, page, popup and frame tracking, dialogs, downloads, console, and the request and response events. They are paid once per target, and correctness is the hard part.
- `page.evaluate` for snap, find, text and links (1 ms overhead).
- `goto`. Raw `Page.navigate` saved about 30 ms on a page with an OOPIF, but surf's `usable()` quiet windows (60 to 80 ms or more) dominate, and refs and frames depend on Playwright's frame state being current. Revisit only if `open` timing shows Playwright's wait on top.
- `keyboard.press` and `type` (2 CDP calls, 3 ms). The key table, modifiers and macOS commands are worth having for 1 ms.
- `selectOption`, `setInputFiles`, `filechooser`, `drag`, `pdf`, cookies, `waitForURL` and `waitForLoadState`, and every non-CSS selector (`text=`, `role=`, `>>`). These are rare, already cheap (`selectOption` 6 ms), or depend on the injected selector engine.
- `locator.click` as the fallback after fastact, because it handles covered, animating and offscreen elements and retries. When fastact falls back with `animating`, `covered` or `hidden`, pass `noWaitAfter: true` if surf's own `finish` barrier will run anyway. That saves about 12 ms of `waitForSignalsCreatedBy` and `Page.enable` epilogue.

After these steps the next real speedup for surf is in its own settle windows (section 1), not in Playwright.
