# To do

## CAPTCHA handoff: call the person only for the CAPTCHA

When an agent hits a CAPTCHA, surf brings that exact page to the front, the person solves it, and the agent carries on alone.

1. surf detects the CAPTCHA (the existing `hint:` detector: reCAPTCHA, hCaptcha including the escalated image challenge, Turnstile, Amazon's checkbox checkpoint).
2. It prints the page URL and opens that tab in a visible window in front of the person, with the same cookies and session. It also sends a desktop notification: "surf needs you: solve the CAPTCHA on <site>".
3. surf watches the page and detects when the CAPTCHA is solved: the challenge iframe is gone, the response token field is filled, or the page navigates away.
4. As soon as it is solved, surf closes the visible tab, goes back to headless, and returns control to the agent's CLI call with the page state. The agent continues without the person.
5. The person never does anything except the CAPTCHA. No sign-in steps, no closing windows, no telling the agent they are done.

Notes:
- Build on `surf handoff`, which already shows the page and waits. What is new is auto-triggering on detection, the notification, solve detection without a `--url` or `--text` condition, and closing the window by itself.
- With `SURF_AGENT`, only the agent that hit the CAPTCHA waits. Others keep running.
- Time out after 10 minutes with a clear error, and leave the tab open for the person.
- No automated solving and no solving services. The person solves it.

## Other open items

- Chrome's session restore piles up blank about:blank tabs at launch (11 seen on a5h-walls). New tabs also start at 766px tall before reaching 1280x800.
- Sign the real a5harib profile back in to claude.ai (needs the person for the hCaptcha, a good first test of the handoff above).
- Google One Tap via FedCM on other sites (medium.com, quora.com, stackoverflow.com) is untested since the dialog-clearing fix.
- Gmail redirects after load, so `snap` right after `open` can fail with "Execution context was destroyed".
- `open` can wait up to 8s on a page whose body is only "Loading...". `click --snap` can add up to 450ms when nothing changes.
- The fix that skips SPA views parked off-screen is only proven by a fixture, not on real Gmail.
