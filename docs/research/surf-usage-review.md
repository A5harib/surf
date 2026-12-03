# How agents use surf in T3 Code, and what to fix

Source: every `command_execution` item in T3 Code's `statev2.sqlite` from 2 Nov to 3 Dec 2026, plus the user messages that mention surf. 2,544 shell calls ran surf, across 130 threads and 96 distinct `SURF_AGENT` names. 50 of those calls failed outright; many more "succeeded" only because the agent wrapped surf in `timeout`, `head` or `2>&1`.

## Where surf is used

| Project | surf calls | What for |
|---|---|---|
| five-times (Moxel) | 1,248 | Instagram reel hunting, comment sprees, posting reels to IG/FB/Threads/X, Meta stats, testing Shopify and WordPress plugins |
| ashariblinkedin | 572 | Indeed and LinkedIn job applications, scheduled LinkedIn image posts |
| hilcrest | 220 | Meta Business Suite, Ads Manager, competitor social audits |
| cli (surf itself) | 194 | CAPTCHA work, the Indeed skill, debugging surf |
| other (talentico, WeNote, Blinked, no project) | ~310 | Screenshots of local dev sites, research, Gmail, Google AI Studio |

Top sites: instagram.com (272 URLs), Indeed (191), LinkedIn (102), localhost (97), Facebook and Ads Manager (139), x.com (61). The a5harib profile carries almost everything; hilcrest is the only other one in real use.

Command mix: `wait` 1,204, `open` 930, `eval` 770, `snap` 573, `click` 545, `screenshot` 432, `text` 353, `find` 220. `eval` coming third is the clearest signal in the data. Agents drop to raw JavaScript whenever surf has no command for the job.

## What goes wrong

**1. Blind waiting.** 890 calls use `surf wait <ms>`, adding up to 82 minutes of fixed sleeps. Another 309 shell `sleep`s add 32 more minutes (some are deliberate pacing between posts). Only 136 use `--idle` and 103 use `--text`. Agents don't know what to wait for after a click, so they guess.

**2. Agents don't trust surf to return.** 462 calls are wrapped in `timeout N surf`. Exit code 124 shows up in Shopify checkout, WordPress admin, Instagram posting and localhost screenshots. In the worst case an `eval` on x.com hung for 3 hours. Because that agent counted as "mid-command", `show` and `stop` were refused for every other agent on a5harib until the daemon was killed by hand.

**3. Output too long to use.** 553 `snap` calls pipe into `head`, `sed -n` or `grep`. 142 more set `--max`. Agents want one part of the page or one kind of element, then throw the rest away. `snap main` failed on pages with no `<main>`.

**4. `eval` doing jobs surf should do.** Sampled evals fall into five buckets:
- Calling site JSON APIs with the page's cookies (Instagram `web_profile_info`, `x-ig-app-id` + CSRF headers). These failed with `Unexpected token '<'` whenever Instagram returned an HTML login or rate-limit page, and the agent got no hint why.
- Scrolling the whole page in 500px steps so lazy images load before `screenshot --full`. The same loop was pasted into at least four threads.
- Removing the Next.js dev overlay (`nextjs-portal`) before screenshots of localhost.
- Pulling lists: `querySelectorAll(...).map(...)` for job cards, reel links, video sources, Unsplash images.
- Yes/no checks such as `/Apply now/.test(document.body.innerText)`.

**5. `--profile a5harib` on every call.** It appears 4,665 times. `SURF_PROFILE` and `surf profile use` already exist, but agents never use them because the skill and every brief say `--profile a5harib`. The user also types "surf a5harib" as shorthand in chat.

**6. Agents forget to clean up.** `surf done` ran in 17 of 130 threads. Idle shutdown covers this now, but tabs from 96 agent names piled up until it did.

**7. Platform rough edges.**
- Git Bash paths: `screenshot /c/Users/...` wrote to `C:\c\Users\...` and failed with ENOENT.
- PowerShell (opencode and Antigravity agents): `surf open ... --snap` died with `ChildProcess.kill`, and six Meta Ads calls failed with empty output.
- The Chrome profile is tracked in git. Commits fail with `Cookies: Permission denied` while Chrome runs, and `git status` is always full of LevelDB churn.

**8. CAPTCHA and walls.** This was the biggest user complaint and is mostly fixed (auto-tick, live handoff, careful input). Two gaps remain from TODO.md: a handoff still blocks that agent's own commands, and nothing tells the user a handoff window is waiting.

## What to build, in order

1. **Per-command deadline and lock expiry.** Give `eval` and every other command a default deadline (30 s for eval, overridable with `--timeout`). When it passes, the daemon frees the agent's busy flag and returns an error. No more 3-hour locks, and agents can drop the `timeout` wrapper.
2. **`surf fetch <url> [--json] [--header k=v]`.** Runs fetch inside the tab with its cookies, adds the CSRF and app-id headers it can see, and reports `got HTML (login page?) status 200` instead of a JSON parse error. This replaces most Instagram and Graph evals.
3. **Smarter waits after actions.** Make `click` and `fill` wait for the navigation or DOM change they caused, the way `open` already does, and print what changed. Add `wait --change` for the case where nothing navigates. Then lead the skill with "never `wait <ms>`; use `--text`, `--url`, `--gone` or `--idle`".
4. **`screenshot --full` scrolls first** to trigger lazy loading, and `--hide <selector>` hides overlays. Hide `nextjs-portal` by default on localhost.
5. **Filtered reads.** `snap --grep <text>`, `snap --within <target>` (falls back to `body` instead of failing on a missing `main`), and `surf list <selector> [--attr href,src]` that prints one line per element. Those three cover the `| head` habit and the `querySelectorAll` evals.
6. **`surf has <text|target>`** that exits 0 or 1, for checks like "already applied?".
7. **Project default profile.** Read a `.surf` file (one line: `profile=a5harib`) from the working directory upward. Update the skill and the job/comment briefs to stop passing `--profile` everywhere.
8. **Path and shell fixes.** Convert `/c/...` paths to `C:/...` in the client. Test the PowerShell path with `--snap` and quoted args.
9. **Take the Chrome profile out of git.** Build the `surf sync push/pull` encrypted cookie blob already scoped in `synced-browser.md`, then add `home/profiles/*/profile/` to `.gitignore`.
10. **Finish the CAPTCHA items** from TODO.md: a desktop notification when a handoff opens, and letting only the agent that hit the wall wait.

Items 1 to 3 remove most failures and most wasted time. Each is a change to the daemon, not to the skill.

## Method

Queries ran read-only against `~/.t3/userdata/statev2.sqlite` (`orchestration_v2_projection_turn_items`). A call counts as a surf call if its shell input contains `surf` followed by a space at a command boundary. Durations come from each item's `startedAt` and `completedAt`. The extract is in the session scratchpad as `surf_calls.json` and is not kept.
