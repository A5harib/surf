---
name: google-login-stays-per-computer
description: Never copy google.com or youtube.com cookies between computers. On 2027-01-01 a copied login was refused and the original was ended too
metadata:
  type: project
---

`src/merge.js` (`staysHere`) keeps google.* and youtube.* cookies out of the shared account copy.

**Why:** profile `blinked` was signed in to Google on one PC. Opened on a second PC with the same cookies it was signed out, and a minute later the first PC was signed out too. The exact cause was not isolated (a Clerk Google sign-in was tried in the same profile minutes before), but testing it again costs a real login.

**How to apply:** only revisit with a throwaway Google account. See [[one-account-one-browser]].
