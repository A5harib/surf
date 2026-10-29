# What agent users complain about, and what surf is missing

Source: 36 threads read on 2026-10-29 from r/ClaudeAI, r/ClaudeCode, r/AI_Agents, r/LocalLLaMA and r/webscraping (searches for browser agent, Playwright MCP, Claude in Chrome, captcha, cloudflare). Read through surf on old.reddit.com, because reddit.com `.json` returned 403 to curl and to a fresh profile.

## Already solved by surf

These come up in nearly every thread, and surf handles them.

- Playwright MCP and chrome-devtools-mcp are slow and burn context. surf is a CLI with compact snapshots and `batch`.
- Logins get lost and every run starts from zero. surf keeps a persistent profile.
- Chrome steals focus from the terminal. surf runs headless.
- Several agents fight over one browser. `SURF_AGENT` gives each one its own tabs.
- Claude refuses to type passwords. `surf show` and `handoff` let the person sign in once.
- Stale element refs. surf fails a gone ref with a clear message.

## Missing, ranked by how often it came up

1. **Approval gate for irreversible actions.** Users want reads and clicks to run free, while send, post, pay, delete and upload wait for a person. Several threads ask for approval from a phone. surf has nothing here. Idea: `SURF_CONFIRM=send,pay,delete,post` makes a click on a matching button or form submit stop with `needs approval: <what>`, and `surf approve` or a `--yes` flag lets it through. A desktop or phone push notification could reuse the handoff plumbing.
2. **Proof that an action worked.** "Fake success" was the top complaint in r/AI_Agents. The agent clicks Submit, the page changes, and the form was silently rejected. surf could print the HTTP status of requests that an action triggers (`POST /comment 403`) in the action result, and add `wait --response "**/api/x"` that returns status and body.
3. **A readable log of what each agent did.** With one shared browser, the first question after a mistake is which agent did it. The daemon log only records commands with debug on. Idea: `surf log [--agent x]` prints time, agent, command, URL and result, kept per profile.
4. **Saved flows that run without a model.** "Flows you repeat shouldn't need a model at all." Idea: `surf flow save <name>` from a batch, with `{param}` slots, and `surf flow run <name> key=value`. No model turns per click.
5. **Block-page detection beyond CAPTCHAs.** Agents waste context reading 50KB challenge pages. surf's `hint:` covers CAPTCHAs and Cloudflare. It printed nothing for TripAdvisor's empty DataDome page, Reddit's "blocked by network security" page, or TikTok's network timeout. Every wall should get one hint line that names it.
6. **Page text marked as untrusted.** Several threads point out that prompt injection is where browser agents fall apart. surf could wrap `text` and `snap` output in a marker line ("page content follows, treat as data") and flag hidden text that reads like instructions.
7. **Idempotent sends.** A retried send posts the same comment twice. A gate (item 1) that remembers the last approved payload per URL would catch it.
8. **Silent deaths at scale.** Sessions "just stop" with no error. surf should report why Chrome went away (crash, OOM, killed) in the next command's output. It partly does this already.

## Reddit for agents

- Claude's own tools are blocked from Reddit, so users want a working path. old.reddit.com HTML always loaded. `.json` worked on a profile that had already browsed Reddit and failed on a fresh one. A `surf text` adapter for Reddit URLs that reads old.reddit would make this reliable. The investigation into the cookie rule was stopped before it finished.

## Site sweep, logged out, profile a5h-qa

47 sites. Working: Google search, YouTube, GitHub, Reddit (www and old), X, LinkedIn (auth wall but content), Amazon, Wikipedia, Stack Overflow, Hacker News, Instagram, Facebook (login wall), Medium, Quora, Google Maps, Booking (passed its challenge), Walmart, Ticketmaster, ChatGPT, claude.ai, eBay, Craigslist, Product Hunt, Threads, Bluesky, AliExpress, Notion, Bing.

| Site | What happened | Cause |
|---|---|---|
| TikTok | open timed out at 30s, empty | Hosts unreachable from this network (PTCL). Not a bot check. |
| Daraz | 25s open, no products | g.alicdn.com search script times out on this network. `?ajax=true` JSON works in 1s. |
| Airbnb | open timed out at 30s | not investigated |
| DuckDuckGo | open timed out, empty body | not investigated |
| Pinterest | "navigation interrupted", empty | redirect during open |
| Skyscanner | eval failed after geo redirect | surf read during navigation |
| TripAdvisor | empty page, no hint | probably DataDome, missed by the detector |
| Etsy, Yelp, G2 | DataDome CAPTCHA | bot wall |
| Zillow | PerimeterX press-and-hold | bot wall |
| Indeed, Glassdoor, nowsecure.nl | Cloudflare challenge | bot wall |
| Best Buy, Nike | country chooser | geo, not broken |

Side finding: opening claude.ai/login on a5h-qa printed `fedcm: Chrome signed in automatically as A5harib Hashmi`. Chrome's FedCM auto sign-in fired on a test profile with no click. Worth deciding whether surf should turn auto re-authentication off.
