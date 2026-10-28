---
name: use-a5harib-profile
description: User, 2026-10-28: run every surf task on the a5harib profile
metadata:
  type: feedback
---

Use the surf `a5harib` profile for all browser tasks (`surf --profile a5harib ...`, or it is already the default after `surf profile use a5harib`).

**Why:** the user asked for it directly. It is their logged-in profile.

**How to apply:** check `surf profile` shows `* a5harib` before browsing; if not, pass `--profile a5harib`. Throwaway test profiles (like `exttest`) are fine for testing surf itself, never for the user's tasks. On this PC (HP, 2026-10-28) a5harib is signed in to Chrome sync, Instagram (as getmoxel) and X. The user let me turn off Extensions sync for this profile only, and `surf ext solo` is on, so only surf's own extensions (radar-ig, radar-x, radar-yt from moxel/social-radar) run in the agent's Chrome.

Related: [[github-login]]
