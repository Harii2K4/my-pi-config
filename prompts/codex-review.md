---
description: Start a Codex code review in a background terminal
argument-hint: "[uncommitted | commit <sha> | base <branch>] [focus or title]"
---
Start a background terminal that runs `codex review` for this request:

`${ARGUMENTS:-review my uncommitted changes}`

Infer the command from the request:

- Use exactly one review target: `--uncommitted`, `--commit <sha>`, or `--base <branch>`.
- Default to `--uncommitted` when no target is specified.
- Add `--title <title>` only when the user asks for a title.
- Add a short positional review prompt only when the request gives a review focus or other instructions. Keep it concise and preserve the user's intent.
- Shell-quote every generated value safely.

Run the command with the `bg_start` tool in the current project directory. Use a short, specific terminal title. Do not run the review in the foreground. After starting it, report the command and mention that `/ps` shows its progress.
