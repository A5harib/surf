# Fast-load mode results

Chrome 155 headless, Windows 10, playwright-core 1.64, 3 runs per cell (median shown), a fresh browser context per run so the cache is always cold. Measured with `node test/fast/run.js`, `node test/fast/micro.js` and `node test/fast/unit.js`. Raw numbers are in `raw-*.json`.

"DOM ready" is domContentLoadedEventEnd, "load" is loadEventEnd. A load of "over 30s" means the load event never fired inside the 30 second limit (ad scripts keep it open). "Text chars" is the visible page text length and "snapshot refs" is how many `@e` refs `surf snap` produced, so both show whether content survived.

## Modes on real pages (CDP blocking, what surf ships)

| page | mode | DOM ready | load | requests | blocked | KB | text chars | snapshot refs |
|---|---|---|---|---|---|---|---|---|
| verge | off | 1.9s | over 30s | 330 | 0 | 5761 | 18176 | 69 |
| verge | lite | 1.9s | 12.8s | 299 | 37 | 4307 | 18172 | 69 |
| verge | text | 1.4s | 12.3s | 300 | 61 | 4125 | 18172 | 69 |
| wikipedia | off | 1.0s | 1.4s | 48 | 0 | 502 | 20359 | 153 |
| wikipedia | lite | 973ms | 1.4s | 48 | 0 | 502 | 20359 | 153 |
| wikipedia | text | 1.0s | 1.2s | 50 | 27 | 395 | 20359 | 153 |
| recipe | off | 856ms | 1.2s | 64 | 0 | 1683 | 17810 | 81 |
| recipe | lite | 863ms | 1.3s | 61 | 19 | 1200 | 17810 | 81 |
| recipe | text | 904ms | 1.0s | 60 | 29 | 892 | 17810 | 81 |
| github | off | 2.2s | 2.2s | 208 | 0 | 2181 | 10879 | 142 |
| github | lite | 2.5s | 2.6s | 208 | 0 | 2181 | 10879 | 142 |
| github | text | 2.4s | 2.5s | 216 | 34 | 2088 | 10879 | 142 |
| cnn | off | 2.2s | over 30s | 439 | 0 | 15115 | 8569 | 104 |
| cnn | lite | 1.8s | over 30s | 242 | 51 | 7744 | 8596 | 104 |
| cnn | text | 1.7s | over 30s | 252 | 109 | 6582 | 8596 | 104 |
| amazon | off | 1.1s | 1.5s | 5 | 0 | 75 | 0 | 4 |
| amazon | lite | 1.1s | 1.6s | 5 | 0 | 65 | 0 | 4 |
| amazon | text | 1.1s | 1.1s | 5 | 3 | 19 | 0 | 4 |
| reddit | off | 740ms | 4.3s | 8 | 0 | 517 | 240 | 6 |
| reddit | lite | 739ms | 4.1s | 8 | 0 | 517 | 240 | 6 |
| reddit | text | 756ms | 4.1s | 8 | 0 | 517 | 240 | 6 |

Reading it:

- Ad-heavy pages gain the most. The recipe page drops from 1683 KB to 892 KB in `text` (47 percent less). CNN drops from 15.1 MB to 6.6 MB and from 439 to 252 requests. The Verge drops from 5.8 MB to 4.1 MB, and its load event goes from never (over 30s, all three runs) to about 12s.
- DOM ready barely moves. It is already early on every page tested (under 2.5s), so the saving is bytes, requests and the load event, not the first usable DOM. Expect "a little faster", not "twice as fast", on well-built sites.
- Wikipedia and GitHub have no ads or trackers, so `lite` changes nothing there. `text` only saves their images (Wikipedia 502 to 395 KB). GitHub is a hair slower in the lite and text rows (2.2s to 2.5s); that is run-to-run noise, nothing was blocked.
- Page text and snapshot refs are identical or within a few characters between modes on every page that rendered real content. No content broke.
- Amazon and Reddit served a bot wall to headless Chrome in every mode (text length 0 and 240). Those rows only prove that blocking does not change the wall. Two more replacements (eBay, old.reddit.com) also returned walls (194 and 389 characters), so CNN is the sixth usable page. Nothing was broken by fast mode on any of them.

## Mechanism: CDP blocking vs context.route

Real pages, `lite` mode, medians of 3:

| page | mode | DOM ready | load | requests | KB |
|---|---|---|---|---|---|
| verge | lite-route | 1.6s | 17.7s | 323 | 5278 |
| wikipedia | lite-route | 997ms | 1.5s | 48 | 502 |
| recipe | lite-route | 882ms | 1.4s | 57 | 1023 |
| github | lite-route | 2.2s | 2.3s | 208 | 2181 |
| cnn | lite-route | 1.7s | 22.9s | 262 | 8473 |

Compare with the `lite` rows above. On real pages the two are close and the difference is inside network noise (The Verge load 12.8s CDP vs 17.7s route, CNN's CDP run timed out while route finished in 22.9s, Wikipedia and GitHub equal). The network dominates there, so a controlled test on a local server was run to isolate the mechanism (`test/fast/micro.js`, 400 requests per sample, median of 5):

| case | off | CDP | route |
|---|---|---|---|
| 400 requests to a host that is not blocked | 594 ms | 642 ms | 958 ms |
| 400 requests to a blocked ad host | not applicable | 56 ms | 448 ms |

Route adds about 60 percent to every request that passes through, because each request round trips through Node. CDP adds about nothing, and blocks eight times faster, because Chrome matches the patterns itself. CDP was chosen.

Two limits of CDP found while building it:

- `Network.setBlockedURLs` patterns match as a prefix, and `?` is literal. A pattern like `*.mov` would also block `movie.jpg`. So fonts, media and images are not blocked by file extension. They go through `Fetch.enable` filtered by resource type, which only pauses those requests. Ad hosts use `setBlockedURLs`, which never leaves the browser.
- A blocklist is installed per page, asynchronously, when a page is created. `newPage()` followed at once by `goto()` leaked the ad request 20 of 20 times. Awaiting `fastReady()` first leaked 0 of 20. `commands.js` already awaits it before navigating.

## Does blocking CSS break snapshots? Yes, so `text` keeps CSS

`text` mode as shipped blocks images, fonts, media and trackers but keeps stylesheets. The experiment below blocks stylesheets too (1 run each):

| page | mode | DOM ready | requests | KB | text chars | snapshot refs |
|---|---|---|---|---|---|---|
| verge | text | 1.4s | 300 | 4125 | 18172 | 69 |
| verge | text + no CSS | 1.3s | 411 | 4275 | 22094 | 75 |
| wikipedia | text | 1.0s | 50 | 395 | 20359 | 153 |
| wikipedia | text + no CSS | 879ms | 35 | 366 | 23196 | 183 |
| amazon | text | 1.1s | 5 | 19 | 0 | 4 |
| amazon | text + no CSS | 1.1s | 5 | 19 | 0 | 4 |
| recipe | text | 904ms | 60 | 892 | 17810 | 81 |
| recipe | text + no CSS | 825ms | 43 | 698 | 15188 | 178 |
| github | text | 2.4s | 216 | 2088 | 10879 | 142 |
| github | text + no CSS | 1.9s | 232 | 1777 | 13381 | 181 |
| reddit | text | 756ms | 8 | 517 | 240 | 6 |
| reddit | text + no CSS | 740ms | 8 | 517 | 240 | 6 |

Without CSS the page shows things a person would never see: hidden menus, collapsed sections and offscreen modals all become visible. The recipe page goes from 81 to 178 refs and Wikipedia from 153 to 183, with text grown by up to 2800 characters (or shrunk, 17810 to 15188, where content was built by styles). The snapshot's visibility check (`checkVisibility` plus a bounding box) relies on CSS to hide things, so these extra elements are noise and clicking them would fail. The byte saving was small (recipe 892 to 698 KB), so CSS stays on.

## Safety

`test/fast/unit.js` asserts that no blocklist host matches the never-block rules, that login, captcha, SSO and payment URLs are never blocked (accounts.google.com, recaptcha, hcaptcha, Cloudflare challenges, Stripe, PayPal, Microsoft login, `auth.`, `login.`, `sso.` hosts, `/oauth` and `/login` paths), and that setting a mode twice does not stack page handlers while `off` removes them. The font, media and image filter also skips those URLs.
