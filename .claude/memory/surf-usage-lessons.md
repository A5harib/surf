---
name: surf-usage-lessons
description: Measured on a5harib 2026-10-22: which surf techniques are fastest for agents
metadata:
  type: reference
---

- `batch` known steps: 3 opens + 3 reads took 2.7-3.3s vs 4.0-5.1s as separate calls (about 40% faster).
- One tab beats several: `open` blocks, so `open --new` + `tab n` adds calls with no parallelism (7.9s for 3 tabs).
- Lists: `snap --max 2000` is enough for HN top 10 (80-280ms). Structured data: one `eval` returning lines, not arrays (arrays pretty-print).
- Screenshots: `--scale 0.5` halves bytes; `marks` is slow on dense pages (1.4s on HN) and labels overlap there; use it only to locate things.
- `fast lite` gives nothing on a warm cache and each toggle costs 3-5s; leave it off unless pages are cold and ad-heavy.
- `links <word>` (120ms) is more reliable than `find` for links: `find "Releases"` returned "Changelog" first on github.com/microsoft/playwright.
- Pass absolute forward-slash paths to `pdf` and `screenshot`.

Bugs seen: tabs show "(untitled)" for background tabs; `tab close` prints the whole list; `marks` names the HN logo `link "link"`.
