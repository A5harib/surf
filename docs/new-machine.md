# Set up surf on a new machine

The profiles live in this repo under `home/`. Cloning gets you the `a5harib`
profile's history, settings and extensions. Logins come across two ways,
because Chrome locks saved cookies and passwords to the Windows account that
wrote them, so the committed copies will not decrypt on a new PC.

## 1. Clone and install

```
git clone https://github.com/A5harib/surf.git "$HOME/Desktop/html/cli"
cd "$HOME/Desktop/html/cli" && node scripts/install.js
```

`surf profile` should now list `a5harib` and the rest.

## Saved logins from your other computers

Open Surf from its icon. If this PC is signed in to Doppler, click "Save my sessions to my database" on the home page once.
It then lists every device and the sites each one is signed in to (Instagram, YouTube, Gmail). "Open" opens that site, signed in,
in its own window, and never changes a profile already on this PC. Sites Surf cannot be sure about are left off the list, but
their cookies still come along when you open anything from the same profile. The list of known sites is HOME_SITES in `src/sites.js`.
Each PC writes only its own rows (`<profile>@<hostname>`), and saves when a window closes or the daemon stops.
From a terminal: `surf sync list`, `surf sync pull --from "<profile>@<hostname>"`.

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
