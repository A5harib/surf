# The CAPTCHA fix

Date: 2026-11-12. Chrome 155, Windows 10, headless, Pakistan IP. Background reading is in `captcha-causes.md`.

## The cause

surf was failing the Cloudflare check itself.

After every `open` and every action, surf looks at the page for walls (`BLOCKERS` in `src/commands.js`). That look ran in the page's own JavaScript world and included `document.querySelector('[name="cf-turnstile-response"]')`. A Cloudflare challenge page watches its own world for that question. Only a solver bot asks it, so the challenge fails and reloads, forever. A plain Chrome window never asks, which is why the same profile passed by hand.

Measured on `https://www.scrapingcourse.com/cloudflare-challenge`, fresh profile per run:

| What ran during the challenge | Result |
|---|---|
| Nothing | Passes in about 4 s |
| `1+1`, `document.title`, `querySelectorAll('a[href]')` in the page's world | Passes (10 of 11 runs) |
| `querySelectorAll('[name=cf-turnstile-response]')` in the page's world | Fails, 5 of 5 |
| The same query from an isolated world | Passes |
| Evaluating inside the Turnstile iframe, reading its accessibility tree | Passes |

Stock Playwright and the rebrowser driver behave the same here. The driver was not the cause.

## What changed

1. `src/iso.js`. The wall check and the token check now run in an isolated world (`Page.createIsolatedWorld`). Same DOM, none of the page's script. `test/auth` has a trap page that fails the suite if surf ever asks the page's world about CAPTCHA markers again.
2. `src/captcha.js`. surf ticks Turnstile, reCAPTCHA and hCaptcha boxes. For Turnstile it now waits until the widget asks for the click, read from the iframe's accessibility tree. The first version clicked at 3.7 s, during "Verifying...", and that click failed checks that would have passed alone.
3. `src/hints.js`. Every iframe and worker gets the full client hints, not only the top page.
4. `rebrowser-playwright-core` replaces `playwright-core`, so `Runtime.enable` is never sent. bot-detector.rebrowser.net is all green. `SURF_DRIVER=playwright` goes back.

## The cost of item 4

Without `Runtime.enable`, console messages do not stream in. `surf console` now enables Runtime for the length of the read, takes Chrome's replay of the page's messages, and disables it. Messages from before the last navigation are lost. A page can see the leak during that read.

## Tested

- Indeed, real `a5harib` profile, headless: blocked at 03:05 ("ticked the box but the check did not pass"), through at 03:43 after the fix. The widget asked for a click, surf waited for it, clicked once, and the job list loaded. Two more Indeed pages and a restart passed with no check.
- scrapingcourse.com Cloudflare challenge: 0 of 5 before, 3 of 3 after, in 5 to 7 s.
- nowsecure.nl, Google's reCAPTCHA demo, and the three vendor test-key fixtures in `test/auth`: pass.

## Not fixed

- Picture puzzles, sliders and audio still go to the person through `surf handoff`.
- 2captcha.com's demo page returns Cloudflare's "Attention Required" block page. That is an IP or firewall rule, not a challenge, and nothing in the browser changes it.
- Sites that rate limit an account (many form submits in a few minutes) will still escalate. The skill tells agents to space submits 60 to 90 s apart.

## Follow-up, same day: Indeed's submit CAPTCHA

After the fix above, four Indeed applications went through between 16:14 and 16:22. From the fifth on, the review
page showed an "I'm not a robot" box, and ticking it opened a picture puzzle. The same profile scored 0.9 on a
reCAPTCHA v3 score page at that moment, so the browser's fingerprint was not the reason.

What surf's input looked like to a script on the page: the pointer appeared on the target and pressed in the same
millisecond, and text arrived with no key events. reCAPTCHA is loaded on every apply page and scores that.

Change: on a page that loads a reCAPTCHA, hCaptcha or Turnstile script, clicks travel along a curve, rest, press and
hold, and text up to 120 characters is typed key by key (`careful()` in `src/fastact.js`). Other pages keep the fast
path. `test/auth` records the events on a fixture page and checks both.

Not proven: that this keeps Indeed from showing the box. It can only be measured by applying, and Indeed also counts
submits per account. Yesterday the box came after 14 submits, today after 4.

## Later the same day: the box surf did not see, and a handoff that keeps the form

Live test at 22:04 on commit 59c676f: the review page showed the box, surf neither ticked it nor hinted, and a
click on it by hand opened a picture puzzle. Careful input did not stop the escalation once Indeed had started it.

Why surf was silent: Indeed's page has two reCAPTCHA widgets. The invisible badge one already holds a 2489
character token in its own `g-recaptcha-response` field, and surf read any filled field as "this box is solved".
Fields inside `.grecaptcha-badge` no longer count.

The handoff: `src/liveview.js` streams the tab with `Page.startScreencast` to a local page and sends the person's
mouse and keys back as input events. Chrome is not restarted and the tab is not reloaded. Tested with
`test/auth/fixtures/volatile.html`, a page whose state lives only in memory: the draft id is the same after the
handoff, and the Chrome pid too. With a CAPTCHA on the page the handoff ends by itself when it is passed.
`--window` keeps the old restart for passkeys and file pickers.

Not done from here: a person solving a real picture puzzle on Indeed through the view.
