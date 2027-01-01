---
name: show-sites-not-profiles
description: User, 2027-01-01: in any Surf screen, "sessions" means signed-in sites (Instagram, YouTube), not surf profiles
metadata:
  type: feedback
---

When a Surf screen lists sessions, list the sites that are signed in, in one list (not per device, see [[one-account-one-browser]]). Profile names are only a small label for telling two accounts on one site apart.

**Why:** the first version of the home page listed profiles (a5harib, work) and the user asked why it did not show Instagram, YouTube and so on. Surf is meant for people who never open a terminal, and profiles are an internal idea.

**How to apply:** site detection is `signedInSites` in `src/sites.js`. Add a site only with a cookie that exists solely while signed in.
