import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { basename } from "node:path";
import {
  createBashToolDefinition,
  createLocalBashOperations,
  isToolCallEventType,
  type BashOperations,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import type {
  AutocompleteItem,
  AutocompleteProvider,
  AutocompleteSuggestions,
} from "@earendil-works/pi-tui";

const MAX_COMPLETIONS = 100;
const CACHE_TTL_MS = 60_000;
const MAX_CACHE_ENTRIES = 128;

/**
 * Start without automatic rc loading, then source each user rc file exactly
 * once. The command itself is passed as argv data and evaluated only after the
 * rc files have defined aliases and functions.
 */
const ZSH_STARTUP = [
  '[[ -r "${ZDOTDIR:-$HOME}/.zshenv" ]] && source "${ZDOTDIR:-$HOME}/.zshenv"',
  '[[ -r "${ZDOTDIR:-$HOME}/.zprofile" ]] && source "${ZDOTDIR:-$HOME}/.zprofile"',
  '[[ -r "${ZDOTDIR:-$HOME}/.zshrc" ]] && source "${ZDOTDIR:-$HOME}/.zshrc"',
].join("; ");

/**
 * Session-scoped completion worker. The expensive .zshrc/plugin initialization
 * happens once; each stdin line is one base64 query and each stdout line is one
 * base64 NUL-delimited completion response.
 */
const COMPLETION_SERVER_DRIVER = String.raw`
set -u
zmodload zsh/zpty || exit 1
zsh_bin=$1
max=$2
tmpdir=$(mktemp -d) || exit 1
chmod 700 "$tmpdir"
out=$tmpdir/out
ready=$tmpdir/ready
trap 'zpty -d pi_completion 2>/dev/null || true; rm -rf -- "$tmpdir"' EXIT HUP INT TERM
quote() { print -r -- ${"$"}{(q)1}; }
startup='${ZSH_STARTUP}'
init="$startup; typeset -gi __pi_count=0; function compadd { local -a __pi_matches; builtin compadd -O __pi_matches \"\$@\" 2>/dev/null; local __pi_match; for __pi_match in \"\${__pi_matches[@]}\"; do (( __pi_count >= $max )) && break; print -rn -- \"\$PREFIX\"\$'\\0'\"\$__pi_match\"\$'\\0' >> $(quote "$out"); (( ++__pi_count )); done; builtin compadd \"\$@\" }; function _pi_reset { BUFFER=''; CURSOR=0; __pi_count=0; : > $(quote "$out") }; zle -N _pi_reset; bindkey '^V' _pi_reset; bindkey '^I' expand-or-complete; : > $(quote "$ready")"
zpty -b pi_completion "$zsh_bin" -dfi
zpty -w pi_completion "$init"$'\n'
integer waited=0
while [[ ! -e $ready && $waited -lt 300 ]]; do sleep 0.01; (( waited++ )) || true; done
[[ -e $ready ]] || exit 2
print -r -- READY

while IFS= read -r query_b64; do
  query=$(print -rn -- "$query_b64" | base64 -d) || { print; continue; }
  rm -f -- "$out"
  # Ctrl-V is rebound to an isolated reset widget; editor control characters
  # are rejected before queries reach this process.
  zpty -w pi_completion $'\026'"$query"$'\t'
  integer query_waited=0 stable=0 last_size=-1 current_size=-1
  while (( query_waited < 25 )); do
    sleep 0.01
    (( query_waited++ )) || true
    if [[ -s $out ]]; then
      current_size=$(wc -c < "$out")
      if (( current_size == last_size )); then
        (( stable++ )) || true
        (( stable >= 4 )) && break
      else
        stable=0
        last_size=$current_size
      fi
    fi
  done
  if [[ -s $out ]]; then base64 -w0 -- "$out"; fi
  print
 done
`;

class ZshCompletionServer {
  private child: ChildProcessWithoutNullStreams | undefined;
  private cwd = "";
  private buffer = "";
  private readyPromise: Promise<boolean> | undefined;
  private resolveReady: ((ready: boolean) => void) | undefined;
  private pending: Array<(line: string | undefined) => void> = [];
  private queue: Promise<unknown> = Promise.resolve();

  async start(cwd: string): Promise<boolean> {
    this.stop();
    this.cwd = cwd;
    this.buffer = "";
    this.readyPromise = new Promise<boolean>((resolve) => {
      this.resolveReady = resolve;
    });
    const child = spawn(
      getZshPath(),
      ["-dfc", COMPLETION_SERVER_DRIVER, "pi-zsh-completion-server", getZshPath(), String(MAX_COMPLETIONS)],
      { cwd, env: process.env, stdio: ["pipe", "pipe", "pipe"] },
    );
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onData(chunk));
    child.stderr.resume();
    child.on("exit", () => this.handleExit(child));
    child.on("error", () => this.handleExit(child));

    const timeout = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_500));
    const ready = await Promise.race([this.readyPromise, timeout]);
    if (!ready) this.stop();
    return ready;
  }

  query(command: string, signal: AbortSignal): Promise<string | undefined> {
    const task = this.queue.then(async () => {
      if (signal.aborted) return undefined;
      if (!this.child && !(await this.start(this.cwd))) return undefined;
      return this.queryNow(command);
    });
    this.queue = task.then(() => undefined, () => undefined);
    return task;
  }

  stop(): void {
    const child = this.child;
    this.child = undefined;
    this.resolveReady?.(false);
    this.resolveReady = undefined;
    for (const resolve of this.pending.splice(0)) resolve(undefined);
    if (child && !child.killed) {
      // EOF lets the worker leave its read loop and run the EXIT cleanup trap.
      child.stdin.end();
      child.kill("SIGTERM");
      const forceKill = setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      }, 250);
      forceKill.unref();
    }
  }

  private queryNow(command: string): Promise<string | undefined> {
    const child = this.child;
    if (!child?.stdin.writable) return Promise.resolve(undefined);
    return new Promise<string | undefined>((resolve) => {
      let settled = false;
      const finish = (line: string | undefined) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(line);
      };
      this.pending.push(finish);
      const timer = setTimeout(() => {
        this.stop();
        finish(undefined);
      }, 1_000);
      child.stdin.write(`${Buffer.from(command, "utf8").toString("base64")}\n`);
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    while (true) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newline + 1);
      if (this.resolveReady) {
        if (line !== "READY") continue;
        const resolve = this.resolveReady;
        this.resolveReady = undefined;
        resolve(true);
        continue;
      }
      this.pending.shift()?.(line);
    }
  }

  private handleExit(child: ChildProcessWithoutNullStreams): void {
    if (this.child !== child) return;
    this.child = undefined;
    this.resolveReady?.(false);
    this.resolveReady = undefined;
    for (const resolve of this.pending.splice(0)) resolve(undefined);
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function isExecutableZsh(path: string | undefined): path is string {
  if (!path || basename(path) !== "zsh") return false;
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function getZshPath(): string {
  const candidates = [
    process.env.PI_USER_BASH_SHELL,
    process.env.SHELL,
    "/usr/bin/zsh",
    "/bin/zsh",
  ];
  return candidates.find(isExecutableZsh) ?? "/bin/zsh";
}

export function buildZshCommand(command: string): string {
  const startupAndEval = `${ZSH_STARTUP}; eval -- "$1"`;
  return (
    `exec ${shellQuote(getZshPath())} -dfc ${shellQuote(startupAndEval)} ` +
    `pi-zsh ${shellQuote(command)}`
  );
}

type CompletionPair = { prefix: string; value: string };
type CacheEntry = { expiresAt: number; pairs: CompletionPair[] };

function parseCompletionOutput(stdout: string, commandText: string): CompletionPair[] {
  if (!stdout || stdout.length > 512 * 1024) return [];

  let decoded: Buffer;
  try {
    decoded = Buffer.from(stdout.trim(), "base64");
  } catch {
    return [];
  }

  const fields = decoded.toString("utf8").split("\0");
  const pairs: CompletionPair[] = [];
  const seen = new Set<string>();

  for (let i = 0; i + 1 < fields.length; i += 2) {
    const prefix = fields[i] ?? "";
    const value = fields[i + 1] ?? "";
    if (!value || !commandText.endsWith(prefix)) continue;
    if (/[\0-\x1f\x7f]/.test(prefix) || /[\0-\x1f\x7f]/.test(value)) continue;

    // The same value can be emitted by several completion groups with
    // different PREFIX values. Prefer the shortest valid replacement.
    const previousIndex = pairs.findIndex((pair) => pair.value === value);
    if (previousIndex >= 0) {
      if (prefix.length < pairs[previousIndex]!.prefix.length) {
        pairs[previousIndex] = { prefix, value };
      }
      continue;
    }

    const key = `${prefix}\0${value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    pairs.push({ prefix, value });
    if (pairs.length >= MAX_COMPLETIONS) break;
  }

  return pairs;
}

async function loadAliases(pi: ExtensionAPI, cwd: string): Promise<Map<string, string>> {
  const marker = `__PI_ZSH_ALIASES_${process.pid}_${Date.now()}__`;
  const script = `${ZSH_STARTUP}; print -rn -- "$1"$'\\0'; typeset name; for name in \${(k)aliases}; do print -rn -- "$name"$'\\0'"$aliases[$name]"$'\\0'; done`;
  const result = await pi.exec(getZshPath(), ["-dfc", script, "pi-zsh-aliases", marker], {
    cwd,
    timeout: 2_000,
  });
  if (result.code !== 0) return new Map();

  const fields = result.stdout.split("\0");
  const start = fields.indexOf(marker);
  if (start < 0) return new Map();

  const aliases = new Map<string, string>();
  for (let i = start + 1; i + 1 < fields.length; i += 2) {
    const name = fields[i] ?? "";
    const value = fields[i + 1] ?? "";
    if (/^[A-Za-z_][A-Za-z0-9_.+-]*$/.test(name) && value) aliases.set(name, value);
  }
  return aliases;
}

/** Expand only the leading command word. This covers normal agent calls such
 * as `ls -la` without attempting unsafe, quote-blind rewriting inside a shell
 * program. Complex commands can use the explicit zsh tool instead. */
function expandLeadingAlias(command: string, aliases: Map<string, string>): string {
  let expanded = command;
  const visited = new Set<string>();
  for (let depth = 0; depth < 16; depth++) {
    const match = expanded.match(/^(\s*)([A-Za-z_][A-Za-z0-9_.+-]*)(?=\s|$)/);
    if (!match) break;
    const name = match[2]!;
    const value = aliases.get(name);
    if (!value || visited.has(name)) break;
    visited.add(name);
    expanded = `${match[1]}${value}${expanded.slice(match[0].length)}`;
  }
  return expanded;
}

function createZshAutocompleteProvider(
  server: ZshCompletionServer,
  current: AutocompleteProvider,
  cwd: string,
): AutocompleteProvider {
  const cache = new Map<string, CacheEntry>();

  return {
    triggerCharacters: ["!"],

    async getSuggestions(lines, cursorLine, cursorCol, options): Promise<AutocompleteSuggestions | null> {
      const line = lines[cursorLine] ?? "";
      const beforeCursor = line.slice(0, cursorCol);
      const shellMatch = beforeCursor.match(/^(!!?)(.*)$/s);
      if (!shellMatch) {
        return current.getSuggestions(lines, cursorLine, cursorCol, options);
      }

      const commandText = shellMatch[2] ?? "";
      // PTY input controls (Enter, Tab, Esc, etc.) must never come from editor
      // text. Multiline commands can still be executed; only completion falls
      // back to Pi's built-in provider for such input.
      if (!commandText || /[\0-\x1f\x7f]/.test(commandText)) {
        return current.getSuggestions(lines, cursorLine, cursorCol, options);
      }

      const cacheKey = `${cwd}\0${commandText}`;
      const cached = cache.get(cacheKey);
      let pairs = cached && cached.expiresAt > Date.now() ? cached.pairs : undefined;

      if (!pairs) {
        const output = await server.query(commandText, options.signal);
        if (options.signal.aborted || output === undefined) {
          return current.getSuggestions(lines, cursorLine, cursorCol, options);
        }

        pairs = parseCompletionOutput(output, commandText);
        cache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, pairs });
        if (cache.size > MAX_CACHE_ENTRIES) {
          cache.delete(cache.keys().next().value as string);
        }
      }

      if (pairs.length === 0) {
        return current.getSuggestions(lines, cursorLine, cursorCol, options);
      }

      // A completion invocation normally uses one PREFIX, but some completers
      // emit multiple groups. Keep the largest useful group so one replacement
      // prefix remains valid for every displayed item.
      const groups = new Map<string, CompletionPair[]>();
      for (const pair of pairs) {
        const group = groups.get(pair.prefix) ?? [];
        group.push(pair);
        groups.set(pair.prefix, group);
      }
      const selected = [...groups.entries()].sort((a, b) => b[1].length - a[1].length)[0];
      if (!selected) return current.getSuggestions(lines, cursorLine, cursorCol, options);

      const [prefix, matches] = selected;
      const items: AutocompleteItem[] = matches.map(({ value }) => ({
        value,
        label: value.trimEnd() || value,
        description: "zsh",
      }));
      return { prefix, items };
    },

    applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
      return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
    },

    shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
      const beforeCursor = (lines[cursorLine] ?? "").slice(0, cursorCol);
      if (/^!!?/.test(beforeCursor)) return false;
      return current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
    },
  };
}

export default function zshCompletionsExtension(pi: ExtensionAPI): void {
  const local = createLocalBashOperations();
  let aliases = new Map<string, string>();
  const completionServer = new ZshCompletionServer();
  const zshOperations: BashOperations = {
    exec(command, cwd, options) {
      return local.exec(buildZshCommand(command), cwd, options);
    },
  };

  // User-entered ! and !! commands run with aliases, functions, and environment
  // from the user's zsh rc files.
  pi.on("user_bash", () => ({ operations: zshOperations }));

  // Agents normally reach for the built-in bash tool. Transparently expand a
  // leading zsh alias there (for example ls -> eza) while leaving all other
  // bash commands untouched. The explicit zsh tool handles functions, env,
  // aliases later in a compound command, and other shell-specific behavior.
  pi.on("tool_call", (event) => {
    if (!isToolCallEventType("bash", event)) return;
    event.input.command = expandLeadingAlias(event.input.command, aliases);
  });

  // Give agents an explicit opt-in zsh tool. It retains Pi's normal streaming,
  // cancellation, timeout, process-tree cleanup, and output truncation behavior.
  const zshTool = createBashToolDefinition(process.cwd(), { operations: zshOperations });
  pi.registerTool({
    ...zshTool,
    name: "zsh",
    label: "zsh",
    description:
      "Execute a command in zsh after securely loading the user's .zshenv, .zprofile, and .zshrc. " +
      "Use this only when the command needs the user's zsh aliases, functions, PATH, or shell-specific environment. " +
      "Output is truncated to Pi's standard 50KB/2000-line limit.",
    promptSnippet: "Run commands that require the user's zsh configuration",
    promptGuidelines: [
      "Use zsh instead of bash when a command requires the user's zsh aliases, functions, PATH, or rc-file environment; otherwise prefer bash.",
    ],
  });

  // Tab completion is intentionally scoped to Pi's !/!! shell input so zsh
  // candidates never interfere with normal prompts, slash commands, or paths.
  pi.on("session_start", async (_event, ctx) => {
    const [loadedAliases] = await Promise.all([
      loadAliases(pi, ctx.cwd),
      ctx.mode === "tui" ? completionServer.start(ctx.cwd) : Promise.resolve(false),
    ]);
    aliases = loadedAliases;
    if (ctx.mode !== "tui") return;
    ctx.ui.addAutocompleteProvider((current) =>
      createZshAutocompleteProvider(completionServer, current, ctx.cwd),
    );
  });

  pi.on("session_shutdown", () => {
    completionServer.stop();
  });
}
