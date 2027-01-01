---
name: one-account-one-browser
description: User, 2027-01-01: every computer on one Google account is the same browser. Logouts propagate too. No database token on computers
metadata:
  type: feedback
---

One source of truth per Google account. Never keep separate sessions per PC and never use "newest wins": the user wants it to feel like the same browser opened on another device. Only record which PC a login first came from.

**Why:** the per-device version, and a proposal where a logout stayed local, were both rejected as incoherent.

**How to apply:** computers reach the database only through the Surf Remote site. Everything must also work from the command line alone. Any Google account can sign up and sees only its own computers. See [[show-sites-not-profiles]].
