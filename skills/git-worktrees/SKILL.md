---
name: git-worktrees
description: Manage Git worktrees with the wt CLI. Use this skill by default whenever the user mentions worktrees, parallel work, parallel branches, or separate checkouts for agents.
compatibility: Unix systems with the wt binary preferred; Git is the fallback.
---

# Use `wt` for Worktrees

First check whether the CLI exists:

```sh
command -v wt >/dev/null 2>&1
```

When it exists, use `wt` for every worktree add, list, remove, and cleanup operation. Do not bypass a `wt` error with `git worktree`; fix the invocation or report the error. Ordinary non-worktree Git commands are still allowed.

## Discover the current interface

Treat CLI help as the source of truth instead of guessing or relying on this skill for every flag:

```sh
wt --help
wt add --help
wt list --help
wt remove --help
wt clean --help
```

Use `--json` for agent and script invocations. Success is one JSON object on stdout; errors are one JSON object on stderr. Preserve and inspect the exit code.

Important distinction:

- `wt add --path <local-repo-path>` selects a repository by filesystem path. Omit it when already inside the desired repository.
- `wt list <repo-name>`, `wt remove --repo <repo-name>`, and `wt clean --repo <repo-name>` select an already managed repository by name.

Typical lifecycle:

```sh
wt add <worktree-name> [--path <local-repo-path>] [--branch <branch>] [--base <ref>] --json
wt list <repo-name> --json
wt remove <worktree-name> --repo <repo-name> --json
wt clean --repo <repo-name> --dry-run --json
```

A missing branch is created; an existing branch is checked out directly and must not be combined with `--base`. Git permits one checkout per branch.

Removal preserves the branch and committed changes. Use `--force` only when the user explicitly intends to discard staged, unstaged, untracked, and ignored files. Cleaning only prunes stale registrations and empty safe containers.

## Fallback only when `wt` is unavailable

Only when `command -v wt` fails, use native commands after checking their help:

```sh
git worktree --help
git worktree list --porcelain
git worktree add -b <new-branch> <path> <base>
git worktree add <path> <existing-branch>
git worktree remove <path>
git worktree prune
```

Never force removal without explicit user intent.
