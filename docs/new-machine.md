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
