# Claude Code subagents

Select `harness: "claude"` in `subagent_spawn` to run the installed Claude Code CLI through the same Effect services as Pi, Codex, and OpenCode.

```json
{
  "harness": "claude",
  "name": "review parser",
  "prompt": "Review src/parser.ts for correctness. Do not edit files. Report bugs with file and line references.",
  "working_dir": "/path/to/trusted/project",
  "model": "sonnet",
  "reasoning_effort": "high"
}
```

## Requirements and options

- The adapter requires a POSIX system, such as Linux or macOS, for process-group cleanup.
- `claude` must be on Pi's `PATH` and authenticated. Run `claude auth login` outside Pi if needed.
- The working directory must be trusted by Pi. Headless Claude skips its own workspace trust dialog, so the adapter rejects untrusted directories.
- `model` accepts a Claude Code alias or full model ID. Omitting it uses the native configured default.
- `reasoning_effort` maps `off` and `minimal` to `low`. The values `low`, `medium`, `high`, `xhigh`, and `max` pass through. Claude Code and the selected model determine which levels are supported. Omit it for the native default.
- `agent` remains an OpenCode-only option.

The adapter targets the flags supported by Claude Code 2.1.310. An older CLI that lacks these flags will fail the run with its CLI error; update Claude Code rather than removing the permission controls.

## Permissions

The adapter uses `--permission-mode acceptEdits --permission-prompts none`. Claude can edit files under its native permission policy. Commands that require permission are denied unless the existing native configuration allows them. It never enables `--dangerously-skip-permissions`.

Claude Code still loads its native configuration, project instructions, hooks, and MCP servers. This is not an OS sandbox. Only use working directories and native configuration you trust.

Built-in agent delegation, user questions, and plan-mode transitions are disabled for headless children. The child also receives instructions not to delegate through commands or ask for user input.

## Lifecycle and output

Each turn uses a scoped `claude --print` process with streamed JSON output. Follow-ups resume the native session with `--resume`. Messages sent through `/subagents` while a run is busy queue for the next turn rather than steering the current one.

The adapter translates text, thinking, tool calls, results, model metadata, and context usage into the existing subagent event stream. Context usage comes from the last assistant request, not cumulative session usage.

`subagent_wait`, `subagent_check`, `subagent_list`, `subagent_cancel`, and the `/subagents` UI work unchanged. Cancellation and runtime disposal terminate the process group and escalate to SIGKILL if needed. A private JSONL transcript remains on disk for inspection, including partial runs. Its path appears in session metadata.

## Tests

From `~/.pi/agent/extensions/subagents`:

```sh
npm run check
npm test
```

The default suite uses a local fake CLI. It does not call a model or read authentication credentials.

An opt-in native test makes two short Claude requests and verifies that the second remembers the first:

```sh
PI_CLAUDE_LIVE_TEST=1 npm run test:claude:live
```

This test uses your configured Claude Code model and authentication and can incur model usage. Without the environment variable, it is skipped.

Run `/reload` in Pi after changing the extension so the tool schema includes `claude`.
