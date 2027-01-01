# Set up surf on a new machine

Surf is one file with everything in it (its code, Node, the Bitwarden tool). No git, no Node, no npm.

## 1. Install

Download `surf-win32-x64.exe` from https://github.com/A5harib/surf/releases/latest and run it. It puts surf in
`%LOCALAPPDATA%\Programs\Surf` and on your PATH. Running it over an older install, also one from a git checkout,
switches that computer to the file; profiles and logins stay where they are. `surf update` gets newer releases.

To make that file: `node scripts/package.mjs` (needs Rust). `--publish` also releases it. Deploy the site first when
both changed. A checkout is only for working on surf: `node scripts/install.js` points the `surf` command at it.

## Your logins from your other computers

The installer opens the Surf website. Sign in with Google and press "Link this computer". Every login, profile and open
tab from your other computers comes here, and from then on all of them are one browser: sign in or out on one and it
happens on all of them. Then the Surf window opens for Bitwarden. No screen? `surf remote connect --no-open` prints the
address, and an agent can finish it in surf's own browser. Run `surf remote connect` again any time; it does what is missing.

- `surf sync` says whether this computer is up to date, `surf sync list` lists the sites and where each login came from.
- A window opened with `surf show` is saved when it closes; until then other computers do not see what happened in it.
- Google's own login (Gmail, YouTube, Drive) stays on the computer where you signed in: sign in to Google once on each.
  A copied one was refused on the second computer and then ended on the first. Sites you entered with "Sign in with
  Google" do travel.
- Logins a site keeps in IndexedDB do not travel. Some sites tie a login to one computer and ask again.
- No database key is on any computer: each has its own device key, which you can revoke on the website.

## 2. Passwords, through Chrome Sync

The `a5harib` profile is signed into asharibhashmi7@gmail.com with sync on, so:

```
surf --profile a5harib show
```

Sign into Chrome in the window that opens, leave sync on, close the window.
Passwords, passkeys, bookmarks and extensions come down from the Google account.

## 3. Everything else, through surf show

Sites that are not covered by Chrome's password sync (anything you log into
without a saved password, or a session cookie that outlives a password login)
need one sign-in each:

```
surf --profile a5harib show
```

Sign into whatever the task needs, then close the window. The login persists in
`home/profiles/a5harib` from then on, on this machine.

Do not commit the re-logged-in cookies back from the new machine: they are
locked to that machine too, and would just add weight.
