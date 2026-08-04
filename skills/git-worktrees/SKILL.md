---
name: git-worktrees
description: Manage Git worktrees with the wt CLI. Use this skill by default whenever the user mentions worktrees, parallel work, parallel branches, or separate checkouts for agents.
compatibility: Unix systems with the wt binary preferred; Git is the fallback.
---

# Git Worktrees with `wt`

Use `wt` for worktree operations. Before the first operation, check whether it is available:

```sh
command -v wt >/dev/null 2>&1
```

If `wt` exists, always use it for adding, listing, removing, and cleaning worktrees. Do not bypass a `wt` error with native `git worktree` commands; explain the error or correct the invocation. Other ordinary Git commands remain allowed.

Use `--json` when consuming results programmatically.

## Add

```sh
wt add <worktree-name> [--repo <local-repo-path>] [--branch <branch>] [--base <ref>] --json
```

- `--repo` defaults to the repository containing the current directory.
- `--branch` defaults to the worktree name.
- A missing branch is created from `--base`, or from the current branch when `--base` is omitted.
- An existing branch is checked out directly. Do not pass `--base` for an existing branch.
- A branch cannot be checked out in multiple worktrees.

## List

```sh
wt list --json
wt list <repo-name> --json
wt list --all --json
```

Use `--all` rather than `'*'` in automation.

## Remove

```sh
wt remove <worktree-name> [--repo <repo-name>] [--force] --json
```

Removal preserves the branch and committed changes. Use `--force` only when the user explicitly intends to discard staged, unstaged, untracked, and ignored files.

## Clean stale registrations

```sh
wt clean [--repo <repo-name>] [--all] [--dry-run] --json
```

Prefer `--dry-run` before cleaning when the requested scope is unclear. Cleaning prunes stale registrations; it does not remove active worktrees or branches.

## Help and errors

```sh
wt <command> --help
```

Exit codes are `0` for success, `1` for an operational failure, and `2` for invalid usage. With `--json`, success is one JSON object on stdout and errors are one JSON object on stderr.

## Fallback only when `wt` is unavailable

Only if `command -v wt` fails, use native Git worktree commands:

```sh
git worktree list --porcelain
git worktree add -b <new-branch> <path> <base>
git worktree add <path> <existing-branch>
git worktree remove <path>
git worktree prune
```

Keep Git's protection against checking out one branch in multiple worktrees. Never force removal without explicit user intent.
