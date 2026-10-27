---
name: subagents
description: Use when the user asks to delegate work to subagents.
---

# Subagents

Each outer subagent is headless and has its own context window. It cannot see the parent conversation or ask the user. Give it a self-contained prompt with the relevant paths, constraints, context, and expected output.

## Pi harness

Use `harness: "pi"` when no specialist route applies. Pi inherits the parent model and thinking level when `model` or `reasoning_effort` is omitted.
Use the parent thread model unless specified by user to use a specific model

Pi accepts models shown by `pi --list-models`. Prefer `provider/model-id`; a bare model ID works only when unambiguous.

| Model                            | Recommended effort |
| -------------------------------- | ------------------ |
| inherited parent model           | inherited          |

Pi thinking levels are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`.

## OpenCode harness

Scout is the default agent to use in opencode it is a read-only agent. Use `harness: "opencode"` with `agent: "scout"` for when the user asks for websearch
Models use OpenCode's `provider/model-id` format.The shared reasoning effort is passed as an OpenCode model variant.
If user specifices model and reasoning effort use that or else you can list the available models using `opencode models`.

Omit both model and reasoning effort to use the configured defaults.
**Prefer the use the default model** in the harness

OpenCode must be installed and authenticated.

## Codex harness

Use `harness: "codex"` for browser-related development work. Codex has a Playwright MCP server, so route these tasks to it:

- Reproduce browser or UI failures
- Inspect pages, screenshots, console errors, requests, and DOM state
- Test browser behavior and regressions
- Fix browser-specific application issues and verify the result with Playwright

Also use Codex for raster image generation or editing. Tell the child to use the `imagegen` skill and include the asset requirements and destination path.
Spawn codex with `-sandbox workspace-write` and `--ask-for-approval never`

Codex must be installed and authenticated.

## Claude Code harness

Use `harness: "claude"` to run the installed Claude Code CLI. This is separate from selecting an Anthropic provider model in the Pi harness.

- Omit `model` to use Claude Code's configured default, or pass an alias such as `sonnet` or `opus`, or a full Claude model ID.
- Omit `reasoning_effort` for the native default. `off` and `minimal` map to `low`; `low`, `medium`, `high`, `xhigh`, and `max` pass through. Model support may vary.
- Do not pass `agent`; that option remains OpenCode-only.
- Runs use headless print mode with automatic edit approval and no interactive permission prompts. Commands that need approval are denied unless the native permission configuration already allows them. Permission bypass is not enabled.
- Built-in delegation and user-question tools are disabled. Provide a complete prompt and do not ask the child to spawn more agents.
- Follow-ups through `/subagents` resume the same native session. Messages sent while busy queue for the next turn.

## Spawn and manage

Call `subagent_spawn` with a complete `prompt`, a short `name`, the chosen `harness`, and optional `working_dir`, `agent`, `model`, and `reasoning_effort`. At most four outer subagents run concurrently.

- `subagent_check({ id })` peeks without blocking.
- `subagent_list()` lists all runs.
- `subagent_wait({ ids })` blocks until the selected runs settle.
- `subagent_cancel({ ids })` stops runs while preserving partial transcripts.
- `/subagents` opens the dashboard for inspection or takeover.

Results return automatically. Keep working after a spawn unless the next step depends on its result.
