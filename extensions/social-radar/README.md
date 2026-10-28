# social-radar

Lives in the surf repo (`extensions/social-radar`). Each manifest has a fixed `key`, so the extension IDs, and the data stored under them, stay the same if the folder moves.

Niche research for Moxel on Instagram, X and YouTube. Three agent-made Chrome extensions run inside surf's a5harib profile. Each one copies the API responses the site already loads while surf browses, and keeps parsed records in the extension's storage. `radar.mjs` drives surf to browse, then reads the records back and writes `data/report.md`.

Nothing here posts, likes, follows or sends anything.

## Setup (once)

```sh
surf ext add "C:/Users/HP/Desktop/html/surf/extensions/social-radar/ig" --agent-made
surf ext add "C:/Users/HP/Desktop/html/surf/extensions/social-radar/x" --agent-made
surf ext add "C:/Users/HP/Desktop/html/surf/extensions/social-radar/yt" --agent-made
surf ext solo on --yes    # only after Extensions sync is off for a5harib (done 2026-10-28)
```

Needs ffmpeg on PATH, and a Groq key in `GROQ_API_KEY` or `Desktop/html/next/jarvis-web/.env.local`.

## What each part does

| Feature | Extension | How to run it |
|---|---|---|
| Hook genome: first 3 seconds of niche reels | radar-ig | `ig-collect`, then `ig-hooks`. ffmpeg cuts frames and audio from the reel URL, Groq Whisper transcribes the speech. `data/hooks/<code>/sheet.jpg` holds 4 frames from 0 to 2.25s. An agent reads it and saves the on-screen text with `ig-screen <code> "<text>"`. |
| Reply that won | radar-x | `x-winners <tweet url>` opens the tweet and its quotes page, then ranks replies and quotes against the original's likes. |
| grep your YouTube | radar-yt | Every video opened in the profile gets its captions saved. The extension switches captions on for a moment so the player fetches them, then copies that response. `yt-history` opens your watch history. `yt-grep "<words>"` searches it. |
| Thumbnail and title tests | radar-yt | Every list YouTube shows (search, home, sidebar) is recorded. Test & Compare images are named `hqdefault_custom_N`, so a video with two of those, or two titles, is under test. |
| Bookmark bait | radar-x | Bookmarks / likes for every original tweet seen. |
| Timestamp crowd | radar-yt | Comments that mention a time like 4:32, clustered within 10s. |
| Hook swipe file | all | Reel first 3s, a tweet's first line, a video's first 15s, ranked by lift. |
| Ad mirror | radar-ig, radar-x | Sponsored reels and promoted tweets with how often each was shown. `ig-feed` and `x-feed` scroll the home feeds to sample them. |
| Win windows | all | Day and 4-hour block heatmap of lift, in local time. |

Lift is a post's plays, likes or views divided by the same account's median. Big accounts do not win every table that way.

## Agents can query the extensions directly

```sh
surf ext call radar-ig "return await surf.stats()"
surf ext call radar-ig "return (await surf.reels({minPlays: 10000})).slice(0, 10)"
surf ext call radar-x  "return await surf.bookmarkBait({minLikes: 50})"
surf ext call radar-x  "return await surf.winners('2114776553481445523')"
surf ext call radar-yt "return await surf.search('checkout form')"
surf ext call radar-yt "return await surf.thumbs()"
surf ext call radar-yt "return await surf.crowd('kLneJKAqRtk')"
```

## When a site changes

The extensions walk each JSON response looking for familiar fields (`code` + `play_count` on Instagram, `__typename: "Tweet"` on X, `videoId` + `thumbnail` on YouTube), not fixed paths, so small layout changes do not break them. If a stat stops growing, open the site with surf, run `surf ext call radar-ig "return surf.samples().length"` (Instagram keeps the last 5 raw responses with play counts), and adjust the walker in `bg.js`. Then `surf ext reload`.
