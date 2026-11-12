# To do

## CAPTCHA: what is left

Done on 2026-11-12, see `docs/research/captcha-fix.md`: the wall check no longer trips Cloudflare, surf ticks
boxes itself, input is careful on scored pages, and `surf handoff` shows the live tab with no reload.

Still open:

1. A desktop notification when the handoff window opens.
2. The live view cannot show native UI: passkey prompts, the password manager, file pickers, select popups drawn by the OS. `--window` covers those with a reload.
3. With `SURF_AGENT`, only the agent that hit the wall should wait. Today every command waits.
4. No solving services.

## Other open items

- Chrome's session restore piles up blank about:blank tabs at launch (11 seen on a5h-walls). New tabs also start at 766px tall before reaching 1280x800.
- Sign the real a5harib profile back in to claude.ai (needs the person for the hCaptcha, a good first test of the handoff above).
- Google One Tap via FedCM on other sites (medium.com, quora.com, stackoverflow.com) is untested since the dialog-clearing fix.
- Gmail redirects after load, so `snap` right after `open` can fail with "Execution context was destroyed".
- `open` can wait up to 8s on a page whose body is only "Loading...". `click --snap` can add up to 450ms when nothing changes.
- The fix that skips SPA views parked off-screen is only proven by a fixture, not on real Gmail.
