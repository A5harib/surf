# Synced browser across machines

Question: can surf keep one set of logins usable from several machines, and is
there a service that does it for us?

Today each machine has its own Chrome profile. Chrome encrypts cookies and
passwords with the Windows account (DPAPI), so the copies committed under
`home/profiles/` do not decrypt anywhere else. Chrome Sync carries passwords and
bookmarks, but not session cookies, so every site needs a fresh sign-in per
machine (`docs/new-machine.md`).

There are four ways out. They split on one decision: one browser that every
machine reaches, or one browser per machine with the logins copied between them.

## Option A: one surf daemon, reached over Tailscale (recommended)

Run surf on a machine that stays on (home PC or a small Windows/Linux VPS). Other
machines run only the surf client and talk to that daemon over a private
Tailscale network.

Why it fits: surf already has the split. The client speaks HTTP to the daemon
(`src/client.js:94`) and the daemon drives Chrome over CDP. Nothing has to sync,
because there is only one profile.

What it takes:
- `src/daemon.js:177` listens on `127.0.0.1` and `HOST_OK` (`src/daemon.js:130`)
  rejects other hosts. Add a remote mode: bind to the Tailscale IP and require a
  bearer token instead of the localhost check.
- `src/client.js` reads host and port from local state. Add `SURF_REMOTE=host:port`
  plus the token.
- File commands (screenshots, downloads, uploads) write paths on the daemon's
  disk. They need to stream bytes back to the client instead.
- `surf show` opens a window on the host machine, not yours. Use Chrome Remote
  Desktop or the host screen for manual logins.

Cost: Tailscale free tier, plus the host (free if it's your own PC, about $5 to
$20 a month for a VPS). Roughly 1 to 2 days of work.

Downsides: the host must be on. One Chrome means one profile in use at a time,
which surf already enforces. A VPS has a datacenter IP, which Google, Instagram
and X treat with more suspicion than a home connection. A home PC avoids that.

## Option B: hosted cloud browser (Browserbase, Kernel, Steel, Hyperbrowser)

These run Chrome in their cloud and hand back a CDP websocket. Browserbase calls
its saved profiles "Contexts": you create one, pass it into each session with
`persist: true`, and cookies survive between sessions with no expiry on their
side. Contexts are encrypted at rest. Their documented flow is to log in once by
hand through Live View, then reuse the context.

What it takes: in `src/browser.js`, replace spawning Chrome with a call to their
API that returns a websocket URL, then keep using `connectOverCDP`. `surf show`
becomes a Live View link.

Downsides: it costs money per browser hour, every request comes from a
datacenter IP, and it drops the "real Chrome, real profile" property surf was
built on (`docs/architecture.md`, Chrome over CDP). Expect more captchas and
blocked Google sign-ins. I only verified Browserbase's docs. Kernel, Steel and
Hyperbrowser advertise similar profile features, but I did not confirm the
details.

## Option C: antidetect browser with cloud profiles (GoLogin, Multilogin)

These store each profile in their cloud and launch it locally on whichever
machine asks. Both expose a local API that starts a profile and returns a
debugging port for Puppeteer or Selenium. Multilogin's local API runs on
`localhost:35000`.

What it takes: swap the Chrome spawn for a call to their local API, then attach
over CDP as now.

Downsides: they run their own Chromium fork with a spoofed fingerprint, which is
the opposite of what surf wants. Review sites report Playwright support only for
Multilogin, and one reports GoLogin cloud sync lagging between devices. Prices in
reviews disagree: GoLogin from about $24 to $99 a month, Multilogin from about
$99 a month. Check the vendor sites before paying. Built for running many
accounts; overkill for one person's logins.

## Option D: DIY cookie sync

On the source machine, export state through CDP (`Storage.getCookies` returns
plain, decrypted values) plus localStorage per site. Encrypt the bundle with
`age` and push it to a private store (a private repo or an R2 bucket). On the
target machine, pull, decrypt and load with `Storage.setCookies` at launch.

What it takes: a `surf sync push` and `surf sync pull` command, about a day of
work. Free, and every machine keeps real local Chrome.

Downsides:
- IndexedDB and service worker state are not covered, so some apps still log out.
- Two machines using the same account at once will fight. Last push wins.
- Google can bind its session cookies to the device (Device Bound Session
  Credentials). Those won't transfer, so Google itself still needs a sign-in per
  machine. Chrome Sync already covers that case.
- The bundle holds live sessions for every account. Losing the `age` key means
  losing them all.

## Recommendation

Option A if one machine can stay on. It is the only option where the logins
truly live in one place, and it reuses surf's existing client/daemon split. If
nothing can stay on, Option D. Skip B and C: they trade the real-Chrome property
for convenience and charge for it.

## Sources

- [Browserbase Contexts docs](https://docs.browserbase.com/platform/browser/core-features/contexts)
- [Browserbase website authentication](https://docs.browserbase.com/platform/identity/authentication)
- [Multilogin vs GoLogin comparison, Sendwin](https://blog.send.win/multilogin-vs-gologin-complete-comparison-alternatives-2026/)
- [GoLogin pricing, cross-browser.org](https://cross-browser.org/pricing/gologin-pricing/)
- [Multilogin vs GoLogin, stackarsenal](https://stackarsenal.com/multilogin-vs-gologin/)
