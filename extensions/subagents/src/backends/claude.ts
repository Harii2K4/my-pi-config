/** Claude Code's headless JSONL protocol, with one scoped process per turn. */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Cause, Scope } from "effect";
import { Effect, Queue, Stream } from "effect";
import type { SubagentBackend, SubagentSession } from "../backend.ts";
import type {
  ReasoningEffort,
  RunOutcome,
  SpawnTask,
  SubagentEvent,
  SubagentMeta,
  TranscriptPart,
} from "../domain.ts";
import { SendError, SpawnError } from "../domain.ts";

const FRAME_MAX_BYTES = 4 * 1024 * 1024;
const STDERR_MAX_BYTES = 4096;
const PREVIEW_MAX_LENGTH = 1024;
const FORCE_KILL_AFTER_MS = 2000;
const PIPE_CLOSE_AFTER_MS = 500;
const DISALLOWED_TOOLS = [
  "Agent", "Task", "AskUserQuestion", "EnterPlanMode", "ExitPlanMode",
];
const HEADLESS_INSTRUCTIONS =
  "You are a headless subagent. Do not delegate to other agents or spawn subagents. " +
  "Do not ask the user questions or enter plan mode. Complete the assigned task " +
  "with the available permissions; report blockers rather than requesting approval.";

type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonRecord
    : undefined;
}

function stringValue(value: unknown) {
  return typeof value === "string" ? value : undefined;
}

function nonnegativeNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function boundedError(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, STDERR_MAX_BYTES);
}

function preview(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text?.replace(/\s+/g, " ").trim().slice(0, PREVIEW_MAX_LENGTH);
}

export function mapClaudeEffort(effort: ReasoningEffort | undefined) {
  return effort === "off" || effort === "minimal" ? "low" : effort;
}

export function buildClaudeArgs(task: SpawnTask, sessionId?: string): string[] {
  const effort = mapClaudeEffort(task.reasoningEffort);
  return [
    "--print", "--output-format", "stream-json", "--verbose",
    "--include-partial-messages",
    // acceptEdits does not grant blanket shell permission. Native policy still
    // decides which commands are allowed; headless approval requests are denied.
    "--permission-mode", "acceptEdits", "--permission-prompts", "none",
    "--disallowedTools", DISALLOWED_TOOLS.join(","),
    "--settings", JSON.stringify({ permissions: { deny: DISALLOWED_TOOLS } }),
    "--append-system-prompt", HEADLESS_INSTRUCTIONS,
    ...(sessionId ? ["--resume", sessionId] : []),
    ...(task.model ? ["--model", task.model] : []),
    ...(effort ? ["--effort", effort] : []),
  ];
}

/** Occupancy of the last request, not the cumulative counters in result. */
export function parseClaudeUsage(value: unknown): number | undefined {
  const usage = record(value);
  if (!usage) return undefined;
  const values = [
    usage.input_tokens, usage.cache_read_input_tokens,
    usage.cache_creation_input_tokens, usage.output_tokens,
  ].map(nonnegativeNumber);
  if (values.every((value) => value === undefined)) return undefined;
  return values.reduce<number>((total, value) => total + (value ?? 0), 0);
}

function resolveClaudeBinary() {
  // POSIX groups are required for teardown after the group leader exits.
  // taskkill /T cannot provide that guarantee on Windows without a Job Object.
  if (process.platform === "win32") return undefined;
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.resolve(directory, "claude");
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Continue searching PATH.
    }
  }
  return undefined;
}

function makeTranscript() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-claude-"));
  try {
    fs.chmodSync(directory, 0o700);
    const sessionFilePath = path.join(directory, "transcript.jsonl");
    const fd = fs.openSync(sessionFilePath, "wx", 0o600);
    try {
      fs.fchmodSync(fd, 0o600);
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
    return { fd, sessionFilePath };
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

function groupExists(pid: number) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function signalGroup(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals) {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    try { child.kill(signal); } catch { /* Already gone. */ }
  }
}

/** Never use the leader's exit/close as evidence that its descendants died. */
function terminateGroup(child: ChildProcessWithoutNullStreams, closed: () => boolean) {
  const pid = child.pid;
  if (pid === undefined) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearInterval(poll);
      clearTimeout(force);
      clearTimeout(deadline);
      resolve();
    };
    const closePipes = () => {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const poll = setInterval(() => {
      if (!groupExists(pid)) {
        // Detached descendants outside our group must not hold our pipes open.
        if (!closed()) closePipes();
        finish();
      }
    }, 25);
    const force = setTimeout(() => {
      // Deliberately signal even if the leader has already emitted close.
      signalGroup(child, "SIGKILL");
    }, FORCE_KILL_AFTER_MS);
    const deadline = setTimeout(() => {
      signalGroup(child, "SIGKILL");
      if (!closed()) closePipes();
      finish();
    }, FORCE_KILL_AFTER_MS + PIPE_CLOSE_AFTER_MS);
    signalGroup(child, "SIGTERM");
    if (!groupExists(pid)) finish();
  });
}

interface ActiveRun {
  readonly done: Promise<void>;
  stop(): Promise<void>;
  interrupted: boolean;
}

const makeClaudeSession = (
  task: SpawnTask,
): Effect.Effect<SubagentSession, SpawnError, Scope.Scope> =>
  Effect.gen(function* () {
    // Print mode skips Claude's interactive trust dialog. Check before touching
    // the executable or creating a process, including when resuming a session.
    if (!task.parent.projectTrusted) {
      return yield* new SpawnError({
        message: "Claude Code requires a trusted project because --print skips its trust dialog.",
      });
    }
    if (task.agent !== undefined) {
      return yield* new SpawnError({ message: "Claude Code does not support the agent option." });
    }
    const binary = resolveClaudeBinary();
    if (!binary) {
      return yield* new SpawnError({
        message: process.platform === "win32"
          ? "Claude Code subagents require POSIX process-group support."
          : "claude executable was not found on PATH.",
      });
    }
    const executablePath = binary;
    const events = yield* Queue.make<SubagentEvent, Cause.Done>();
    const transcript = yield* Effect.acquireRelease(
      Effect.try({
        try: makeTranscript,
        catch: (error) => new SpawnError({ message: `Could not create Claude transcript: ${boundedError(error)}` }),
      }),
      (file) => Effect.sync(() => fs.closeSync(file.fd)),
    );
    let closed = false;
    let closing = false;
    let active: ActiveRun | undefined;
    let serial = 0;
    let pending: string[] = [];
    let meta: SubagentMeta = {
      backend: "claude",
      modelLabel: task.model,
      reasoningEffort: mapClaudeEffort(task.reasoningEffort),
      sessionFilePath: transcript.sessionFilePath,
    };
    let transcriptEndsInNewline = true;
    const appendRaw = (bytes: Buffer) => {
      let offset = 0;
      while (offset < bytes.length) {
        offset += fs.writeSync(transcript.fd, bytes, offset, bytes.length - offset);
      }
      if (bytes.length) transcriptEndsInNewline = bytes[bytes.length - 1] === 10;
    };
    const emit = (event: SubagentEvent) => {
      if (!closed) Queue.offerUnsafe(events, event);
    };
    const updateMeta = (patch: Partial<SubagentMeta>) => {
      meta = { ...meta, ...patch };
      emit({ _tag: "MetaChanged", meta: patch });
    };
    const emitQueue = () => emit({
      _tag: "QueueChanged",
      queued: pending.map((text) => ({ text, kind: "follow-up" as const })),
    });
    const startNext = () => {
      if (closed || closing || active || pending.length === 0) return;
      if (!meta.nativeSessionId) {
        pending = [];
        emitQueue();
        emit({ _tag: "BackendError", message: "Cannot resume Claude Code: no native session id was received." });
        return;
      }
      const next = pending.shift()!;
      emitQueue();
      startRun(next);
    };

    function startRun(text: string) {
      if (closed || closing || active) return;
      const runSerial = ++serial;
      emit({ _tag: "UserMessage", text });
      emit({ _tag: "RunStarted" });
      let child: ChildProcessWithoutNullStreams;
      try {
        if (!transcriptEndsInNewline) appendRaw(Buffer.from("\n"));
        appendRaw(Buffer.from(`${JSON.stringify({ type: "pi_subagent_user", serial: runSerial, text })}\n`));
        child = spawn(executablePath, buildClaudeArgs(task, meta.nativeSessionId), {
          cwd: task.cwd,
          env: process.env,
          stdio: ["pipe", "pipe", "pipe"],
          detached: true,
          windowsHide: true,
        });
      } catch (error) {
        // No child exists in this case, so there is no close event to await.
        emit({ _tag: "RunSettled", outcome: { _tag: "Failed", errorText: boundedError(error) } });
        queueMicrotask(startNext);
        return;
      }

      let processClosed = false;
      let settled = false;
      let stopping: Promise<void> | undefined;
      let resolveDone!: () => void;
      const run: ActiveRun = {
        done: new Promise<void>((resolve) => { resolveDone = resolve; }),
        interrupted: false,
        stop: () => stopping ??= terminateGroup(child, () => processClosed),
      };
      active = run;
      let errorText: string | undefined;
      let resultText: string | undefined;
      let sawResult = false;
      let lastAssistantText = "";
      let lastAssistantId: string | undefined;
      let streamedText = "";
      let stderr = Buffer.alloc(0);
      // Grow geometrically, rather than retaining one Buffer per tiny write.
      let frameBuffer = Buffer.alloc(0);
      let frameBytes = 0;
      const tools = new Map<string, { name: string; ended: boolean }>();
      const current = () => !closed && !settled && active === run;
      const fail = (error: unknown) => {
        if (!current()) return;
        if (!errorText) {
          errorText = boundedError(error);
          emit({ _tag: "BackendError", message: errorText });
        }
        void run.stop();
      };
      function malformed(detail: string): never {
        throw new Error(`Malformed Claude Code protocol: ${detail}`);
      }
      const handleMessage = (message: JsonRecord) => {
        if (typeof message.type !== "string") malformed("missing message type");
        // Nested agents are disabled, but resumed sessions may contain their
        // messages. They must never overwrite the top-level answer or usage.
        if (message.parent_tool_use_id != null) return;
        if (sawResult && message.type !== "result") return;
        if (message.type === "system" || message.type === "result") {
          const id = stringValue(message.session_id);
          if (id && id !== meta.nativeSessionId) updateMeta({ nativeSessionId: id });
          const model = stringValue(message.model);
          if (model && model !== meta.modelLabel) updateMeta({ modelLabel: model });
        }
        switch (message.type) {
          case "stream_event": {
            const event = record(message.event);
            if (!event || typeof event.type !== "string") malformed("invalid stream_event");
            if (event.type !== "content_block_delta") break;
            const delta = record(event.delta);
            if (!delta || typeof delta.type !== "string") malformed("invalid content delta");
            if (delta.type === "text_delta" || delta.type === "thinking_delta") {
              const kind = delta.type === "text_delta" ? "text" : "thinking";
              const value = stringValue(kind === "text" ? delta.text : delta.thinking);
              if (value === undefined) malformed("missing delta text");
              if (kind === "text") {
                streamedText += value;
                if (Buffer.byteLength(streamedText) > FRAME_MAX_BYTES) malformed("oversized streamed text");
              }
              emit({ _tag: "AssistantDelta", kind, delta: value });
            }
            break;
          }
          case "assistant": {
            const assistant = record(message.message);
            if (!assistant || !Array.isArray(assistant.content)) malformed("invalid assistant message");
            const parts: TranscriptPart[] = [];
            const starts: Extract<SubagentEvent, { _tag: "ToolStart" }>[] = [];
            for (const value of assistant.content) {
              const part = record(value);
              if (!part || typeof part.type !== "string") malformed("invalid assistant content block");
              if (part.type === "text" || part.type === "thinking") {
                const content = stringValue(part.type === "text" ? part.text : part.thinking);
                if (content === undefined) malformed("invalid assistant text");
                parts.push({ type: part.type, text: content });
              } else if (part.type === "redacted_thinking") {
                parts.push({ type: "thinking", text: "", redacted: true });
              } else if (part.type === "tool_use") {
                const id = stringValue(part.id);
                const name = stringValue(part.name);
                if (!id || !name || !record(part.input)) malformed("invalid tool_use");
                if (tools.has(id)) continue;
                const argsPreview = preview(part.input);
                tools.set(id, { name, ended: false });
                parts.push({ type: "toolCall", toolId: id, name, argsPreview });
                starts.push({ _tag: "ToolStart", toolId: id, name, argsPreview });
              }
            }
            const assistantText = parts.filter((part) => part.type === "text").map((part) => part.text).join("\n");
            const id = stringValue(assistant.id);
            if (assistantText) {
              lastAssistantText = id && id === lastAssistantId
                ? lastAssistantText + assistantText
                : assistantText;
              if (Buffer.byteLength(lastAssistantText) > FRAME_MAX_BYTES) malformed("oversized assistant text");
              lastAssistantId = id;
            }
            streamedText = "";
            if (parts.length) emit({ _tag: "AssistantMessage", parts });
            for (const start of starts) emit(start);
            const tokens = parseClaudeUsage(assistant.usage);
            if (tokens !== undefined) emit({ _tag: "UsageChanged", tokens, contextWindow: meta.contextWindow });
            const model = stringValue(assistant.model);
            if (model && model !== meta.modelLabel) updateMeta({ modelLabel: model });
            break;
          }
          case "user": {
            const user = record(message.message);
            if (!user || (!Array.isArray(user.content) && typeof user.content !== "string")) {
              malformed("invalid user message");
            }
            if (!Array.isArray(user.content)) break;
            for (const value of user.content) {
              const part = record(value);
              if (!part || typeof part.type !== "string") malformed("invalid user content block");
              if (part.type !== "tool_result") continue;
              const id = stringValue(part.tool_use_id);
              if (!id) malformed("tool_result without tool_use_id");
              const tool = tools.get(id);
              if (tool?.ended) continue;
              if (tool) tool.ended = true;
              else tools.set(id, { name: "tool", ended: true });
              const output = Array.isArray(part.content)
                ? part.content.map((block) => stringValue(record(block)?.text) ?? preview(block) ?? "").join("\n")
                : part.content;
              emit({
                _tag: "ToolEnd", toolId: id, name: tool?.name ?? "tool",
                isError: part.is_error === true, outputPreview: preview(output),
              });
            }
            break;
          }
          case "result": {
            if (sawResult) malformed("duplicate result");
            if (typeof message.subtype !== "string" || typeof message.is_error !== "boolean") {
              malformed("invalid result status");
            }
            sawResult = true;
            const modelUsage = record(message.modelUsage);
            if (modelUsage) {
              const entries = Object.entries(modelUsage);
              const selected = (meta.modelLabel ? record(modelUsage[meta.modelLabel]) : undefined)
                ?? (entries.length === 1 ? record(entries[0]![1]) : undefined);
              const contextWindow = nonnegativeNumber(selected?.contextWindow);
              if (contextWindow !== undefined && contextWindow > 0) {
                updateMeta({ contextWindow });
                emit({ _tag: "UsageChanged", contextWindow });
              }
            }
            if (message.is_error || message.subtype !== "success") {
              const errors = Array.isArray(message.errors)
                ? message.errors.map((error) => typeof error === "string" ? error : preview(error)).filter(Boolean).join("\n")
                : undefined;
              fail(errors || stringValue(message.result) || `Claude Code result: ${message.subtype}`);
              break;
            }
            resultText = stringValue(message.result);
            if (resultText === undefined) malformed("success result without text");
            // Partial deltas are replaced by assistant messages. The result
            // normally repeats the final assistant text and is not a new turn.
            if (resultText && resultText.trim() !== lastAssistantText.trim()) {
              emit({ _tag: "AssistantMessage", parts: [{ type: "text", text: resultText }] });
            }
            break;
          }
          // System/status/rate-limit messages and future non-content events are
          // retained in the transcript but do not change the normalized answer.
        }
      };
      const handleFrame = (bytes: Buffer) => {
        if (!current() || errorText || run.interrupted) return;
        try {
          const line = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          if (!line.trim()) return;
          const message = record(JSON.parse(line));
          if (!message) malformed("expected a JSON object");
          handleMessage(message);
        } catch (error) {
          fail(`Invalid Claude Code protocol: ${boundedError(error)}`);
        }
      };
      child.stdout.on("data", (chunk: Buffer) => {
        if (!current() || processClosed) return;
        try { appendRaw(chunk); } catch (error) { fail(`Claude transcript write failed: ${boundedError(error)}`); }
        if (errorText || run.interrupted) return;
        let offset = 0;
        while (offset < chunk.length) {
          const newline = chunk.indexOf(10, offset);
          const end = newline < 0 ? chunk.length : newline;
          const bytes = chunk.subarray(offset, end);
          // Check before parsing, including newline-terminated frames. Checking
          // only the leftover buffer lets a single oversized complete line pass.
          if (frameBytes + bytes.length > FRAME_MAX_BYTES) {
            frameBuffer = Buffer.alloc(0);
            frameBytes = 0;
            fail("Claude Code emitted an oversized protocol frame");
            return;
          }
          const required = frameBytes + bytes.length;
          if (required > frameBuffer.length) {
            const grown = Buffer.allocUnsafe(Math.min(
              FRAME_MAX_BYTES, Math.max(required, frameBuffer.length * 2, 65536),
            ));
            frameBuffer.copy(grown, 0, 0, frameBytes);
            frameBuffer = grown;
          }
          bytes.copy(frameBuffer, frameBytes);
          frameBytes = required;
          if (newline < 0) break;
          handleFrame(frameBuffer.subarray(0, frameBytes));
          frameBytes = 0;
          if (errorText || run.interrupted) return;
          offset = newline + 1;
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (!current() || processClosed) return;
        stderr = Buffer.concat([stderr, chunk.subarray(-STDERR_MAX_BYTES)]).subarray(-STDERR_MAX_BYTES);
      });
      const ioError = (source: string, error: Error) => {
        if (!processClosed) fail(`Claude Code ${source} failed: ${boundedError(error)}`);
      };
      child.on("error", (error) => ioError("process", error));
      child.stdin.on("error", (error) => ioError("stdin", error));
      child.stdout.on("error", (error) => ioError("stdout", error));
      child.stderr.on("error", (error) => ioError("stderr", error));
      child.once("exit", () => {
        // An exited leader can leave tools holding stdout/stderr open. Begin
        // group cleanup now, rather than waiting indefinitely for close.
        void run.stop();
      });
      child.once("close", (code, signal) => {
        processClosed = true;
        if (frameBytes) handleFrame(frameBuffer.subarray(0, frameBytes));
        frameBuffer = Buffer.alloc(0);
        frameBytes = 0;
        void (async () => {
          await run.stop();
          if (settled) return;
          const partialText = resultText || streamedText || lastAssistantText || undefined;
          let outcome: RunOutcome;
          if (run.interrupted || closing) {
            outcome = { _tag: "Interrupted", partialText };
          } else if (errorText || code !== 0 || signal || !sawResult) {
            const detail = errorText ?? (code !== 0 || signal
              ? `Claude Code exited (${signal ?? `code ${code ?? "unknown"}`})`
              : "Claude Code exited without a result");
            const diagnostic = stderr.toString("utf8").trim();
            outcome = {
              _tag: "Failed", partialText,
              errorText: boundedError(`${detail}${diagnostic ? `\n${diagnostic}` : ""}`),
            };
          } else {
            outcome = { _tag: "Completed", finalText: resultText ?? "" };
          }
          settled = true;
          if (active === run) active = undefined;
          emit({ _tag: "RunSettled", outcome });
          resolveDone();
          queueMicrotask(startNext);
        })();
      });
      try {
        // Text input and EOF, never a shell argument or an interactive stdin.
        child.stdin.end(text, "utf8");
      } catch (error) {
        fail(`Claude Code stdin failed: ${boundedError(error)}`);
      }
    }

    yield* Effect.addFinalizer(() => Effect.promise(async () => {
      closing = true;
      pending = [];
      emitQueue();
      const run = active;
      if (run) {
        run.interrupted = true;
        await run.stop();
        await run.done;
      }
      closed = true;
      Queue.endUnsafe(events);
      // The earlier acquisition finalizer closes the fd after process teardown.
      // Keep the private transcript for takeover/debugging after scope closure.
    }));

    emit({ _tag: "MetaChanged", meta });
    startRun(task.prompt);
    return {
      meta: Effect.sync(() => meta),
      events: Stream.fromQueue(events),
      send: (text) => Effect.suspend((): Effect.Effect<void, SendError> => {
        if (closed || closing) return new SendError({ message: "Subagent session is closed." });
        if (!active && serial > 0 && !meta.nativeSessionId) {
          return new SendError({ message: "Cannot resume Claude Code: no native session id was received." });
        }
        if (active || pending.length) {
          pending.push(text);
          emitQueue();
          queueMicrotask(startNext);
        } else {
          startRun(text);
        }
        // Let the event consumer fold RunStarted before callers immediately
        // wait for the new turn on a previously settled session.
        return Effect.yieldNow;
      }),
      interrupt: Effect.promise(async () => {
        if (closed || closing) return;
        pending = [];
        emitQueue();
        const run = active;
        if (!run) return;
        run.interrupted = true;
        await run.stop();
        await run.done;
      }),
    } satisfies SubagentSession;
  });

export const claudeBackend: SubagentBackend = {
  name: "claude",
  capabilities: { steering: false, modelSelection: true, reasoningEffort: true },
  available: Effect.sync(() => resolveClaudeBinary() !== undefined),
  spawn: makeClaudeSession,
};
