# Extensions in the agent's Chrome

`surf ext` gives each profile its own list of extensions (`<home>/extensions.json`). They load into the agent's Chrome, headless or visible. They do not load in `surf show` person mode, which has no debug port.

## How they load

Measured on Google Chrome 156, Windows, 2026-10-28, with a test extension whose content script marks the page:

| Method | Content script ran |
| --- | --- |
| `--load-extension` + `--disable-extensions-except` | no (branded Chrome ignores them since 137) |
| `--enable-unsafe-extension-debugging` + CDP `Extensions.loadUnpacked` over `--remote-debugging-port` | yes |
| same, plus `--disable-extensions` | no (`loadUnpacked` returns an id, nothing runs) |
| same, plus `--disable-extensions-except=<that folder>` | no |
| restart without calling `loadUnpacked` again | no (not persisted) |

So when the list is non-empty, `launch()` in `src/browser.js` swaps `--disable-extensions` for `--enable-unsafe-extension-debugging` and calls `loadUnpacked` for each entry before restoring tabs. With an empty list nothing changes from before.

Side effect: with extensions on, Chrome also runs any extensions synced from the Google account. On the synced a5harib profile (VeePN proxy, Claude, Video Speed Controller and four more) headless Chrome crashed or hung every one to two minutes, and each crash restore doubled the open tabs (10, 17, then 40).

`surf ext solo on --yes` fixes it. surf loads a small guard extension (`src/guard`, `management` permission) at every launch, and it switches off every extension not on the profile's list. The ids it switched off are kept in `<home>/extensions-solo.json`, and `surf ext solo off` switches them back on at the next launch. Chrome syncs an extension's on/off state, so turn off Extensions sync for that profile first (chrome://settings/syncSetup/advanced). On a5harib that was done on 2026-10-28. After that, a long collection run had no crashes.

## Reloading after an edit

A second `loadUnpacked` of the same folder in a running Chrome re-reads it from disk. A quick close and relaunch kept the old `bg.js` in the worker. `chrome.runtime.reload()` unloaded the CDP-loaded extension for the rest of the session. `surf ext reload` therefore loads again in place.

## Agent-made extensions

`surf ext new <name>` writes a Manifest V3 starter (background worker, content script, popup) into `<home>/extensions/<name>` and flags it `agent-made` in the list. `surf ext add <folder> --agent-made` flags a folder an agent wrote itself.

- `surf ext call <name> <js>` evaluates in the extension's service worker through Playwright's `context.serviceWorkers()`. A sleeping MV3 worker is woken by opening one of its pages in a throwaway tab.
- `surf ext open <name> [page]` opens the popup or options page as a normal tab, so `snap` and `click` work on it.
- After a daemon restart the ids are recovered with CDP `Extensions.getExtensions`.

## Sources

`ext add` takes an unpacked folder (used in place), a `.zip` or `.crx` (unpacked into `<home>/extensions`), or a Chrome Web Store URL or id (downloaded from Google's update service as a CRX). Web Store `_metadata` folders are deleted because Chrome refuses unpacked folders with reserved `_` names. Local paths must be absolute: the daemon resolves paths in its own folder, not the caller's.
