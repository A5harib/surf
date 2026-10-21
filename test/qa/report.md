# QA run 1 (v1 code, 2026-10-22)

An agent drove surf through nine real tasks using only the CLI. All nine succeeded.

| Task | Result | Calls | Time | Snapshot chars read |
|---|---|---|---|---|
| Wikipedia infobox lookup | 2 September 2008 | 5 | 5.7s | 16k |
| Hacker News top 5 and top comment | done | 5 | 3.6s | 16k |
| GitHub stars and latest release | 98.2k, v1.64.1 | 4 | 6.0s | 18k |
| httpbin form fill and submit | echo matched | 4 | 2.2s | 2.4k |
| TodoMVC add, complete, filter | done | 23 (7 needed) | 8.0s | 2.8k |
| DuckDuckGo search | done | 3 | 3.9s | 13.5k |
| Scroll to the end of a long page | done, 100% shown | 29 | 12.7s | 0.9k |
| Tabs open, switch, close | done | 21 | 10.1s | 1.6k |
| Viewport and full-page screenshots | full page unreadable | 5 | 11.7s | 0.4k |

## Friction, ranked

1. `eval` returns `undefined` when the code contains `return`, and rejects a trailing `;` and `const`.
2. Links are split from their text on Wikipedia. Hacker News titles, comment links and authors had no refs.
3. TodoMVC toggles (opacity 0) and the hover-only Delete button had no refs.
4. The 15k cap dropped the GitHub Releases sidebar while nav and footer stayed in full.
5. Truncated hrefs lose the URL. No way to get full links.
6. A missing selector waits 10s (select: 20.9s) and the error doesn't name the selector.
7. `click` printed `ok` after a navigation. Batch prints bare `ok` lines with no command name.
8. `click @e999` for a ref never issued waits 1.8s and blames a page change.
9. `eval` prints arrays one element per line.
10. `screenshot --full` has no slicing or scaling. Viewport shot is 805px tall while `snap` says 749.
11. Screenshots are slow: PNG 1.2s, `--el` 3.5s, `--full` 4.7s.
12. Tab indexes are 0-based. `tab close 0` took 1.6s.
13. `surf status` starts a daemon when none is running.
14. A bad `role=` selector shows the raw Playwright parse error.
15. Label noise: `Star98.2k (98.2k)`, `Hacker Newsnew | past`, form labels printed twice.

Worked well: `open --snap`, `fill --enter`, `batch`, the `[selected]`, `[focused]` and `[collapsed]` markers, the scroll progress line, `text <selector>`. Most commands took about 200ms.
