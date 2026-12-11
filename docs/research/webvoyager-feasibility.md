# Can surf run the WebVoyager benchmark from the T3 Code post?

Checked 2026-12-12. Nothing was run: no surf, no evals, no installs.

## Short answer

Yes, with a small adapter. Their exact 20-case T3 numbers can't be reproduced, because that harness was never published.
The public benchmark it is based on can be run on surf.

## What was downloaded

The reply under the post linked PR pingdotgg/t3code#51344. The PR's files hold no WebVoyager harness, and neither does
the author's t3code fork (branch `vishal/stagehand-browser`). The benchmark lives in his Stagehand fork:

- Repo: github.com/vishalanton16/stagehand (main, commit 75c4ead)
- Local copy: `C:\Users\WorkHorizon\Desktop\html\benchmarks\stagehand-webvoyager` (sparse clone, `packages/evals` only)
- Dataset: `packages/evals/datasets/webvoyager/WebVoyager_data.jsonl`, 642 tasks across real sites (Allrecipes, Amazon,
  GitHub, Google Maps...). The default run samples 25.
- Suite: `packages/evals/suites/webvoyager.ts`. Run with `evals run b:webvoyager -l 20 --harness claude_code --tool <surface>`.

## How a CLI like surf plugs in

The eval framework already benchmarks a shell browser CLI: Stagehand's own `browse` CLI, tool surface `browse_cli`.
For that surface the Claude Code runner (`framework/claudeCodeToolAdapter.ts`, `prepareBrowseCliHarnessAdapter`):

1. makes a temp working dir and installs the CLI's SKILL.md under `.claude/skills/`
2. writes a bash wrapper named `browse` onto PATH with a per-run session name
3. lets Claude Code use only Skill and Bash, and only Bash commands that start with `browse`
4. runs `browse stop --force` and deletes the temp dir at the end

surf has the same shape: a shell CLI, a SKILL.md, per-agent sessions (`SURF_AGENT`) and isolated homes (`SURF_HOME`).
A `surf_cli` surface would copy that function with `surf` in place of `browse`.

Scoring needs nothing from surf. An LLM judge reads the agent's final answer and transcript. Token counts come from the
Claude Agent SDK's usage report: input, cache-read, cache-creation and total.

## Why it is not a drop-in

1. **No plugin point.** Tool surfaces are a closed union type (`core/contracts/tool.ts`) and a switch in the adapter.
   Adding surf means editing their framework: the type, the registry, the adapter case, the allowed-command check and
   the prompt text. About 100 lines, kept in our own fork.
2. **Their T3 table can't be reproduced.** The 20 cases, the "Terra medium" model and T3 turn records came from a
   harness inside T3 Code that isn't in either repo. We can compare surf against `browse_cli`, `playwright_mcp` and
   `stagehand_facade` on the same WebVoyager tasks, through the same Claude Code harness. That is a fairer comparison
   than theirs anyway.
3. **It needs the whole monorepo.** `packages/evals` depends on about a dozen `workspace:*` packages. Running needs a full
   clone, `pnpm install`, `pnpm build` and `pnpm build:cli`. The sparse copy is enough to read, not to run.
4. **Keys.**
   - The Claude Code harness runs through `@anthropic-ai/claude-agent-sdk`, which needs `ANTHROPIC_API_KEY`.
     `EVAL_CLAUDE_CODE_EXECUTABLE` can point at the installed `claude`, which may allow a subscription login. Untested.
   - The judge defaults to `google/gemini-3.5-flash`, which needs a Google key. `EVAL_VERIFIER_MODEL` can point it at an
     Anthropic model instead.
   - Browserbase keys are only needed for `-e browserbase`. Local runs don't use them.
5. **Windows is untested.** The wrapper is a `#!/usr/bin/env bash` script with no `.cmd`. Claude Code on Windows runs
   Bash through Git Bash, so it should resolve, but their tests run on macOS and Linux.
6. **Fairness settings for surf.** Each case needs a fresh `SURF_HOME`, so no saved logins and no sync (they used fresh
   incognito tabs), plus `SURF_AGENT` set to the session name. Leave `SURF_CAPTCHA` on and report it: ticking boxes is
   part of what surf offers, but a reader should know it was on.
7. **Cost.** 20 cases times 3 or 4 surfaces is 60 to 80 Claude Code runs on live sites, plus a judge call for each.

## Plan if we go ahead

1. Full clone of the Stagehand fork into `benchmarks/`, `pnpm install` and build. Run its unit tests only.
2. Add a `surf_cli` surface modelled on `browse_cli`. The wrapper sets `SURF_HOME` to a temp dir and `SURF_AGENT` to the
   session name, then calls our `surf`.
3. Smoke test on 3 cases, then run `-l 20` for `surf_cli` and `browse_cli`. Add `playwright_mcp` if the budget allows.
4. Compare success rate, median total tokens, uncached input tokens, browser calls and wall time, the same columns as
   the PR's table.
