---
name: surf-is-one-file
description: User, 2027-01-01: installed surf must never run from or pull a git branch. Everything ships inside one binary
metadata:
  type: feedback
---

Installs and updates use the single file from `scripts/package.mjs`, never a clone or `git pull`.

**Why:** the user's data lives in the database now, so nothing on a computer should depend on the repo's main branch.

**How to apply:** new files surf needs at runtime must be in the list in `scripts/package.mjs`. Check with `node test/package/run.js`. Deploy the site before releasing a binary that needs it. See [[one-account-one-browser]].
