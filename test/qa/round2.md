# QA round 2: real tasks on the a5harib profile (2026-10-22)

| Task | Result | Notes |
|---|---|---|
| Gmail read inbox | pass | |
| Gmail draft | fail | compose view showed no Send button or body field to `find`; nothing saved |
| Google search, YouTube search, Flights, Maps | pass | Flights KHI to DXB from PKR 53,897 |
| GitHub sign-in (saved password autofill) and private repo | pass | 23 commits read |
| Reddit r/programming | pass after UA override | wall before |
| Amazon search and product | pass after UA override | UGREEN 240W 2-pack, PKR 3,872.08 |
| Amazon add to cart | blocked | "I am human" checkpoint |
| Daraz search | partial | page never renders (g.alicdn.com times out on this network); search API works |
| Claude.ai Google sign-in | fail | Google approves, Claude never receives the credential (FedCM likely) |
| Claude.ai email link | blocked | Claude Code permission check on reading the link |
| httpbin form | pass | |

## Surf bugs to fix

1. No `hint:` for Amazon's checkbox checkpoint (`/checkpoint/continue`, "Check the box to continue").
2. `reload` times out after 30s when the load event never fires; should settle on domcontentloaded like `open`.
3. `wait --idle` failure reads like an error on busy pages; say how many requests are pending and that the page may still be usable.
4. `snap --max N` counts characters but help reads like elements; document as chars.
5. `find` right after `open` misses elements that render a moment later; retry briefly.
6. `find "secure link"` missed a Gmail row that `snap` showed (text inside a checkbox name).
7. `tabs` and `navigated ->` print multi-kilobyte OAuth URLs; truncate to ~100 chars.
8. Claude.ai Google sign-in: handle FedCM dialogs over CDP (`FedCm.enable`, `dialogShown`, `selectAccount`).
9. Gmail compose: investigate why the full-screen compose had no Send/body refs.
   Fixed: the compose window sits under `visibility:hidden` wrappers and sets `visibility:visible`; the walk stopped at the first hidden wrapper.
10. Snapshot: file inputs should read as file inputs; parabank fields show `customer.firstName` instead of the "First Name:" label; saucedemo image and title links both get refs with the same name.

## Google apps run (a5-google profile, subagent)

All six passed: Gmail read, Gmail draft (saved then deleted), Calendar event (created then
deleted), Google Doc (created then trashed), YouTube video and pinned comment, Drive recent files.

More surf bugs:

11. `eval` and `snap` on Gmail see hidden cached views of the single-page app (stale "1-20 of 593", repeated refs). Skip elements without layout.
12. `open` returns before the page is usable; `text` right after it printed "trouble loading".
13. `click --snap` misses a dialog that opens a moment after the click.
14. `find` fails on labels with unicode shortcut text ("Discard draft") and can't match plain text.
15. `snap` doesn't show a contenteditable's text; an `eval` returning "" prints nothing.
16. Google Docs canvas text is invisible to `text`; `/export?format=txt` through eval works.
    Fixed: `src/sites.js` makes `text` print the export for Docs (txt), Sheets (csv, current gid) and Slides (txt).
