# To do

## CAPTCHA: what is left for the person

Done on 2026-11-12: the wall check no longer trips Cloudflare (`src/iso.js`), surf ticks Turnstile, reCAPTCHA
and hCaptcha boxes itself (`src/captcha.js`), and every iframe and worker gets the full client hints (`src/hints.js`). See `docs/research/captcha-fix.md`.

Still open, for the cases a tick cannot pass (picture puzzles, a site that refuses the tick):

1. Open only that tab in a visible window with a desktop notification, instead of asking the agent to run `surf handoff`.
2. Detect the solve (token field filled, challenge frame gone, page moved on), close the window and return to headless without the person closing anything.
3. With `SURF_AGENT`, only the agent that hit the wall waits.
4. No solving services.
5. Handoff without a reload. Today it restarts Chrome with a window, and a page that keeps its state in the tab (Indeed's apply form) comes back blank. Show the same headless tab instead, for example a local viewer page fed by Page.startScreencast that forwards clicks and keys.

## Other open items

- Chrome's session restore piles up blank about:blank tabs at launch (11 seen on a5h-walls). New tabs also start at 766px tall before reaching 1280x800.
- Sign the real a5harib profile back in to claude.ai (needs the person for the hCaptcha, a good first test of the handoff above).
- Google One Tap via FedCM on other sites (medium.com, quora.com, stackoverflow.com) is untested since the dialog-clearing fix.
- Gmail redirects after load, so `snap` right after `open` can fail with "Execution context was destroyed".
- `open` can wait up to 8s on a page whose body is only "Loading...". `click --snap` can add up to 450ms when nothing changes.
- The fix that skips SPA views parked off-screen is only proven by a fixture, not on real Gmail.
