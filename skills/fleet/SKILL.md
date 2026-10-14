---
name: fleet
description: How to use the user's NUC (an Arch Linux box reachable as `ssh nuc`) for remote development and tasks. Use whenever the user mentions the nuc, asks to run, build, test or develop something "on the nuc" or "remotely", or wants files copied between this machine and the nuc.
user-invocable: true
---

# Fleet: the NUC

The user has an Arch Linux NUC that can do development work and any other task they hand you.

## Access

- Log in or run commands with `ssh nuc`. The alias is already set up in `~/.ssh/config` with key auth, so it needs no password.
- Run one-off commands as `ssh nuc '<command>'`. For long-running work, use `tmux` or `nohup` on the NUC so a dropped connection doesn't kill the job.

## Layout

- The filesystem is laid out much like this machine's, with the same home structure.
- Do development work in `~/personal/dev` on the NUC.

## Moving files

rsync is installed on both ends:

```bash
rsync -avz ./project/ nuc:~/personal/dev/project/   # here -> nuc
rsync -avz nuc:~/personal/dev/project/ ./project/   # nuc -> here
```

Mind the trailing slashes: `src/` copies the directory's contents, while `src` copies the directory itself. Do a `--dry-run` before any `--delete`.

## Rules

- Never run `sudo` on the NUC.
- Never install, update or remove packages with `pacman`, `yay` or any other system package manager.
- If a task needs a missing program or root access, stop and tell the user the exact command to run, such as `sudo pacman -S <pkg>`. Continue once they confirm it's done.
- Project-local tooling such as a Python venv or `node_modules` inside `~/personal/dev` is fine, because it doesn't touch the system.
