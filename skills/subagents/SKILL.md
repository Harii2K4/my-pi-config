---
name: subagents
description: Use when the user asks to delegate work to subagents.
---

# Subagents

Each outer subagent is headless and has its own context window. It cannot see the parent conversation or ask the user. Give it a self-contained prompt with the relevant paths, constraints, context, and expected output.

Use these routes:

- Pi handles general coding, implementation, review, and analysis.
- OpenCode `scout` handles web fetching, search, and deep research. It is read-only.
- Codex handles browser debugging, browser testing, browser fixes, and raster image generation or editing.

Do not substitute one specialist route for another. In particular, web research goes to OpenCode scout, not Codex.
Use these defaults unless the user specifies .

## Pi harness

Use `harness: "pi"` when no specialist route applies. Pi inherits the parent model and thinking level when `model` or `reasoning_effort` is omitted.

Do not use models from the Anthropic provider, even if one appears in the model list.

Pi accepts models shown by `pi --list-models`. Prefer `provider/model-id`; a bare model ID works only when unambiguous.

| Model                            | Recommended effort |
| -------------------------------- | ------------------ |
| inherited parent model           | inherited          |
| `openai-codex/gpt-5.6-sol`       | `high`             |
| `openai-codex/gpt-5.6-terra`     | `high`             |

Pi thinking levels are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`.

## OpenCode harness

Scout is the default agent to use in opencode it is a read-only agent. Use `harness: "opencode"` with `agent: "scout"` for:

- Web search and source gathering
- Fetching and reading web pages
- Multi-source or deep research
- Read-only research that combines web sources with repository context

Always select `scout`, unless the user specifically asks for another agent.

If the task requires codebase exploration, tell scout to invoke the read-only `explore` subagent with a focused question and the desired thoroughness.

Models use OpenCode's `provider/model-id` format.The shared reasoning effort is passed as an OpenCode model variant.
If user specifices model and reasoning effort use that or else you can list the available models using `opencode models`.
Use `gpt-5.6-sol` with `medium` effort or `deepseek-v4-flash-free` on `high` by default , use free models when the research task isnt that complex.

| Model                     | Recommended effort |
| ---------------           | ------------------ |
| `gpt-5.6-sol`             | `medium`           |
| `gpt-5.6-terra`           | `high`             |
| `gpt-5.6-luna`            | `high`             |
| `deepseek-v4-flash-free`  | `high` or `max`    |

Omit both model and reasoning effort to use the configured defaults.

OpenCode must be installed and authenticated.

## Codex harness

Use `harness: "codex"` for browser-related development work. Codex has a Playwright MCP server, so route these tasks to it:

- Reproduce browser or UI failures
- Inspect pages, screenshots, console errors, requests, and DOM state
- Test browser behavior and regressions
- Fix browser-specific application issues and verify the result with Playwright

Also use Codex for raster image generation or editing. Tell the child to use the `imagegen` skill and include the asset requirements and destination path.

Use `gpt-5.6-sol` with `medium` effort by default. Do not select another Codex model unless the user asks. If a complex task needs `high`, ask the user before spawning it. Never use `max` effort.

| Model           | Recommended effort |
| --------------- | ------------------ |
| `gpt-5.6-sol`   | `medium`           |
| `gpt-5.6-terra` | `high`             |
| `gpt-5.6-luna`  | `high`             |


Spawn codex with `-sandbox workspace-write` and `--ask-for-approval never`

Codex must be installed and authenticated.

## Spawn and manage

Call `subagent_spawn` with a complete `prompt`, a short `name`, the chosen `harness`, and optional `working_dir`, `agent`, `model`, and `reasoning_effort`. At most four outer subagents run concurrently.

- `subagent_check({ id })` peeks without blocking.
- `subagent_list()` lists all runs.
- `subagent_wait({ ids })` blocks until the selected runs settle.
- `subagent_cancel({ ids })` stops runs while preserving partial transcripts.
- `/subagents` opens the dashboard for inspection or takeover.

Results return automatically. Keep working after a spawn unless the next step depends on its result.
