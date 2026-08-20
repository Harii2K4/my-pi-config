/**
 * OpenCode backend implementation over `opencode run`.
 *
 * Each turn runs a scoped OpenCode CLI process with NDJSON output. The first
 * turn creates a native session; later turns resume it with `--session`.
 * OpenCode events are translated into normalized SubagentEvents, send() queues
 * a follow-up while busy, and interrupt kills the full process tree so shell
 * commands cannot continue after the manager reports the run as settled.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Cause, Scope } from "effect";
import { Effect, Queue, Stream } from "effect";
import type { SubagentBackend, SubagentSession } from "../backend.ts";
import type {
  RunOutcome,
  SpawnTask,
  SubagentEvent,
  SubagentMeta,
  TranscriptPart,
} from "../domain.ts";
import { SendError, SpawnError } from "../domain.ts";

const HEADLESS_AGENT = "pi-subagent";
const AGENT_PROBE_TIMEOUT_MS = 10_000;
const FORCE_KILL_AFTER_MS = 2_000;
const PREVIEW_MAX_LENGTH = 1_024;
const STDERR_MAX_LENGTH = 4_096;
const STDOUT_BUFFER_MAX_BYTES = 4 * 1024 * 1024;
const META_EXPORT_MAX_BYTES = 2 * 1024 * 1024;
const META_EXPORT_TIMEOUT_MS = 10_000;
const SESSION_DIR = path.join(os.tmpdir(), "pi-subagents-opencode");

type JsonRecord = Record<string, unknown>;

interface ToolState {
  readonly name: string;
  output: string;
}

interface ActiveProcess {
  readonly child: ChildProcessWithoutNullStreams;
  readonly serial: number;
  exited: boolean;
}

let cachedOpenCodeBinary: string | null | undefined;
let sessionCounter = 0;

// --- Binary + protocol helpers ---------------------------------------------

function executable(file: string) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve once on first use; availability checks after that are allocation-only. */
function resolveOpenCodeBinary() {
  if (cachedOpenCodeBinary !== undefined)
    return cachedOpenCodeBinary ?? undefined;
  const names =
    process.platform === "win32"
      ? ["opencode.exe", "opencode.cmd"]
      : ["opencode"];
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!directory) continue;
    for (const name of names) {
      const candidate = path.join(directory, name);
      if (executable(candidate)) {
        cachedOpenCodeBinary = candidate;
        return candidate;
      }
    }
  }
  cachedOpenCodeBinary = null;
  return undefined;
}

function record(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function stringValue(value: unknown) {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: unknown) {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function safeJson(value: unknown) {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? undefined : text.slice(0, PREVIEW_MAX_LENGTH);
  } catch {
    return undefined;
  }
}

function firstLine(value: unknown) {
  if (typeof value !== "string") return undefined;
  const line = value.split("\n").find((candidate) => candidate.trim());
  return line?.trim().slice(0, PREVIEW_MAX_LENGTH);
}

function boundedError(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(
    0,
    STDERR_MAX_LENGTH,
  );
}

function protocolError(value: unknown) {
  const error = record(value);
  const data = record(error?.data);
  return boundedError(
    stringValue(data?.message) ??
      stringValue(error?.message) ??
      safeJson(value) ??
      "OpenCode run failed",
  );
}

function toolOutput(state: JsonRecord) {
  const output = stringValue(state.output) ?? stringValue(state.error);
  if (output) return output;
  const metadata = record(state.metadata);
  return stringValue(metadata?.output) ?? safeJson(metadata);
}

/** Extract the effective model and variant reported by `opencode export`. */
export function parseOpenCodeSessionMeta(value: unknown) {
  const info = record(record(value)?.info);
  const model = record(info?.model);
  const provider = stringValue(model?.providerID);
  const modelId = stringValue(model?.id) ?? stringValue(model?.modelID);
  const variant = stringValue(model?.variant);
  if (!modelId && !variant) return undefined;
  return {
    ...(modelId
      ? { modelLabel: provider ? `${provider}/${modelId}` : modelId }
      : {}),
    ...(variant ? { reasoningEffort: variant } : {}),
  } satisfies Partial<SubagentMeta>;
}

/** Verify an explicitly selected agent before the security overlay defines it. */
function verifyConfiguredAgent(binary: string, agent: string, cwd: string) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(binary, ["debug", "agent", agent], {
      cwd,
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    let settled = false;
    let exited = false;
    let stderr = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (error) reject(new Error(error));
      else resolve();
    };
    timer = setTimeout(() => {
      void terminateChild(child, () => exited);
      finish(`Timed out while checking OpenCode agent "${agent}".`);
    }, AGENT_PROBE_TIMEOUT_MS);
    child.stdin.end();
    child.stdout.resume();
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-STDERR_MAX_LENGTH);
    });
    child.once("error", (error) => {
      finish(`Could not check OpenCode agent "${agent}": ${boundedError(error)}`);
    });
    child.once("exit", () => {
      exited = true;
    });
    child.once("close", (code, signal) => {
      if (code === 0 && !signal) {
        finish();
        return;
      }
      const detail = firstLine(stderr);
      finish(
        `OpenCode agent "${agent}" is unavailable${detail ? `: ${detail}` : "."}`,
      );
    });
  });
}

/** Add a security overlay to the selected agent in the user's normal config. */
function childEnvironment(agentName: string) {
  let injected: JsonRecord = {};
  const inherited = process.env.OPENCODE_CONFIG_CONTENT;
  if (inherited) {
    try {
      injected = record(JSON.parse(inherited)) ?? {};
    } catch {
      // An invalid inherited override is unusable; keep normal file config.
    }
  }
  const agents = record(injected.agent) ?? {};
  const existingAgent = record(agents[agentName]) ?? {};
  const existingPermission = record(existingAgent.permission) ?? {};
  const existingTools = record(existingAgent.tools) ?? {};
  const mayExplore = agentName === "scout";
  const content = {
    ...injected,
    agent: {
      ...agents,
      [agentName]: {
        ...existingAgent,
        ...(agentName === HEADLESS_AGENT
          ? {
              description: "Headless agent started by Pi's subagents extension",
            }
          : {}),
        mode: "primary",
        tools: {
          ...existingTools,
          task: mayExplore,
          question: false,
        },
        permission: {
          ...existingPermission,
          task: mayExplore ? { "*": "deny", explore: "allow" } : "deny",
          question: "deny",
          plan_enter: "deny",
          plan_exit: "deny",
          doom_loop: "deny",
          external_directory: "deny",
        },
      },
    },
  };
  return {
    ...process.env,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(content),
  };
}

function makeSessionFile() {
  try {
    fs.mkdirSync(SESSION_DIR, { recursive: true });
    return path.join(
      SESSION_DIR,
      `${Date.now()}-${process.pid}-${++sessionCounter}.jsonl`,
    );
  } catch {
    return undefined;
  }
}

// --- The session -----------------------------------------------------------

const makeOpenCodeSession = (
  task: SpawnTask,
): Effect.Effect<SubagentSession, SpawnError, Scope.Scope> =>
  Effect.gen(function* () {
    const binary = resolveOpenCodeBinary();
    if (!binary) {
      return yield* new SpawnError({
        message: "opencode executable was not found on PATH.",
      });
    }
    const executablePath = binary;
    const requestedAgent = task.agent?.trim();
    const agentName = requestedAgent || HEADLESS_AGENT;
    if (requestedAgent && requestedAgent !== HEADLESS_AGENT) {
      yield* Effect.tryPromise({
        try: () =>
          verifyConfiguredAgent(executablePath, requestedAgent, task.cwd),
        catch: (error) => new SpawnError({ message: boundedError(error) }),
      });
    }

    const events = yield* Queue.make<SubagentEvent, Cause.Done>();
    const emit = (event: SubagentEvent) => {
      Queue.offerUnsafe(events, event);
    };

    const sessionFilePath = makeSessionFile();
    const appendSession = (value: unknown) => {
      if (!sessionFilePath) return;
      try {
        const text =
          typeof value === "string" ? value : JSON.stringify(value) ?? "";
        fs.appendFileSync(sessionFilePath, `${text}\n`);
      } catch {
        // The sidecar transcript is best-effort.
      }
    };

    const state = {
      closed: false,
      closing: false,
      activeRun: false,
      interruptRequested: false,
      runSerial: 0,
      process: undefined as ActiveProcess | undefined,
      metaProbe: undefined as ActiveProcess | undefined,
      probedSessionId: undefined as string | undefined,
      pendingPrompts: [] as string[],
      runError: undefined as string | undefined,
      finalText: "",
      lastAssistantText: "",
      stepText: "",
      sawTerminalStep: false,
      stderr: "",
      meta: {
        backend: "opencode",
        modelLabel: task.model,
        reasoningEffort: task.reasoningEffort,
        agentLabel: agentName,
        sessionFilePath,
      } satisfies SubagentMeta as SubagentMeta,
    };
    const tools = new Map<string, ToolState>();
    const environment = childEnvironment(agentName);

    const queuedView = () =>
      state.pendingPrompts.map((text) => ({
        text,
        kind: "follow-up" as const,
      }));

    const startNextQueued = () => {
      if (state.closed || state.activeRun) return;
      const next = state.pendingPrompts.shift();
      if (next === undefined) return;
      emit({ _tag: "QueueChanged", queued: queuedView() });
      startRun(next);
    };

    const settleRun = (outcome: RunOutcome, serial = state.runSerial) => {
      if (!state.activeRun || serial !== state.runSerial) return;
      state.activeRun = false;
      state.interruptRequested = false;
      tools.clear();
      emit({ _tag: "RunSettled", outcome });
      queueMicrotask(startNextQueued);
    };

    const probeEffectiveMeta = (sessionId: string) => {
      if (state.closed || state.probedSessionId === sessionId) return;
      state.probedSessionId = sessionId;
      let output = "";
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(executablePath, ["export", sessionId], {
          cwd: task.cwd,
          env: environment,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          detached: process.platform !== "win32",
        });
      } catch {
        return;
      }
      const active: ActiveProcess = { child, serial: 0, exited: false };
      state.metaProbe = active;
      child.stdin.end();
      child.stderr.resume();
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        output += chunk;
        if (output.length <= META_EXPORT_MAX_BYTES) return;
        output = "";
        timedOut = true;
        void terminateChild(child, () => active.exited);
      });
      child.once("error", () => {
        // Metadata discovery is best-effort. The main run remains authoritative.
      });
      child.once("exit", () => {
        active.exited = true;
      });
      child.once("close", (code, signal) => {
        if (timer) clearTimeout(timer);
        if (state.metaProbe === active) state.metaProbe = undefined;
        if (state.closed || timedOut || code !== 0 || signal) return;
        try {
          const meta = parseOpenCodeSessionMeta(JSON.parse(output));
          if (!meta) return;
          state.meta = { ...state.meta, ...meta };
          emit({ _tag: "MetaChanged", meta });
        } catch {
          // Older OpenCode versions may not expose model metadata in exports.
        }
      });
      timer = setTimeout(() => {
        timedOut = true;
        void terminateChild(child, () => active.exited);
      }, META_EXPORT_TIMEOUT_MS);
    };

    const updateNativeSession = (sessionId: string) => {
      if (state.meta.nativeSessionId === sessionId) return;
      state.meta = { ...state.meta, nativeSessionId: sessionId };
      emit({ _tag: "MetaChanged", meta: { nativeSessionId: sessionId } });
      probeEffectiveMeta(sessionId);
    };

    const emitTool = (part: JsonRecord) => {
      const id =
        stringValue(part.callID) ??
        stringValue(part.callId) ??
        stringValue(part.id);
      const name = stringValue(part.tool) ?? "tool";
      if (!id) return;
      const nativeState = record(part.state) ?? {};
      const status = stringValue(nativeState.status);
      const argsPreview = safeJson(nativeState.input);
      let live = tools.get(id);
      if (!live) {
        live = { name, output: "" };
        tools.set(id, live);
        const toolPart: TranscriptPart = {
          type: "toolCall",
          toolId: id,
          name,
          argsPreview,
        };
        emit({ _tag: "AssistantMessage", parts: [toolPart] });
        emit({ _tag: "ToolStart", toolId: id, name, argsPreview });
      }

      const output = toolOutput(nativeState);
      if (output) {
        live.output = output.slice(-16_384);
        if (status !== "completed" && status !== "error") {
          emit({
            _tag: "ToolUpdate",
            toolId: id,
            outputPreview: firstLine(live.output),
          });
        }
      }
      if (status === "completed" || status === "error") {
        tools.delete(id);
        emit({
          _tag: "ToolEnd",
          toolId: id,
          name: live.name,
          isError: status === "error",
          outputPreview: firstLine(live.output),
        });
      }
    };

    const handleLine = (line: string, serial: number) => {
      if (!line.trim() || !state.activeRun || serial !== state.runSerial)
        return;
      appendSession(line);
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        const message = `Invalid OpenCode protocol line: ${line.slice(0, 512)}`;
        state.runError = message;
        emit({ _tag: "BackendError", message });
        return;
      }
      const message = record(parsed);
      if (!message) return;
      const sessionId = stringValue(message.sessionID);
      if (sessionId) updateNativeSession(sessionId);
      const type = stringValue(message.type);
      const part = record(message.part) ?? {};

      switch (type) {
        case "step_start":
          state.stepText = "";
          break;
        case "text": {
          const text = stringValue(part.text) ?? "";
          if (!text) break;
          state.stepText += text;
          state.lastAssistantText = text;
          emit({ _tag: "AssistantMessage", parts: [{ type: "text", text }] });
          break;
        }
        case "reasoning": {
          const text = stringValue(part.text) ?? "";
          if (text) {
            emit({
              _tag: "AssistantMessage",
              parts: [{ type: "thinking", text }],
            });
          }
          break;
        }
        case "tool_use":
          emitTool(part);
          break;
        case "step_finish": {
          const tokens = record(part.tokens);
          emit({
            _tag: "UsageChanged",
            tokens: numberValue(tokens?.total),
          });
          const reason = stringValue(part.reason);
          if (reason && reason !== "tool-calls") {
            state.sawTerminalStep = true;
            state.finalText = state.stepText || state.lastAssistantText;
            if (reason === "error") {
              state.runError ??= "OpenCode model step failed";
            }
          }
          break;
        }
        case "error": {
          const errorText = protocolError(message.error);
          state.runError = errorText;
          emit({ _tag: "BackendError", message: errorText });
          break;
        }
      }
    };

    function startRun(text: string) {
      if (state.closed || state.activeRun) return;
      const serial = ++state.runSerial;
      state.activeRun = true;
      state.interruptRequested = false;
      state.runError = undefined;
      state.finalText = "";
      state.lastAssistantText = "";
      state.stepText = "";
      state.sawTerminalStep = false;
      state.stderr = "";
      tools.clear();
      emit({ _tag: "UserMessage", text });
      emit({ _tag: "RunStarted" });
      appendSession({ type: "pi_subagent_user", serial, text });

      const args = [
        "run",
        "--format",
        "json",
        "--thinking",
        "--agent",
        agentName,
        "--dir",
        task.cwd,
        ...(state.meta.nativeSessionId
          ? ["--session", state.meta.nativeSessionId]
          : ["--title", task.title]),
        ...(task.model ? ["--model", task.model] : []),
        ...(task.reasoningEffort
          ? ["--variant", task.reasoningEffort]
          : []),
        "--",
        text,
      ];

      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(executablePath, args, {
          cwd: task.cwd,
          env: environment,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          detached: process.platform !== "win32",
        });
      } catch (error) {
        settleRun({ _tag: "Failed", errorText: boundedError(error) }, serial);
        return;
      }
      const active: ActiveProcess = { child, serial, exited: false };
      state.process = active;
      // `opencode run` is non-interactive. Leaving its stdin pipe open makes
      // some versions wait indefinitely before starting the turn.
      child.stdin.end();

      let stdoutBuffer = "";
      let finished = false;
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (serial !== state.runSerial) return;
        stdoutBuffer += chunk;
        while (true) {
          const newline = stdoutBuffer.indexOf("\n");
          if (newline < 0) break;
          const line = stdoutBuffer.slice(0, newline).replace(/\r$/, "");
          stdoutBuffer = stdoutBuffer.slice(newline + 1);
          handleLine(line, serial);
        }
        if (stdoutBuffer.length > STDOUT_BUFFER_MAX_BYTES) {
          stdoutBuffer = "";
          state.runError = "OpenCode emitted an oversized protocol frame";
          emit({ _tag: "BackendError", message: state.runError });
          void terminateChild(child, () => active.exited).then(() => {
            if (state.activeRun && serial === state.runSerial) {
              settleRun(
                {
                  _tag: "Failed",
                  errorText: state.runError ?? "OpenCode protocol failed",
                },
                serial,
              );
            }
          });
        }
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        if (serial !== state.runSerial) return;
        state.stderr = `${state.stderr}${chunk}`.slice(-STDERR_MAX_LENGTH);
      });
      child.once("error", (error) => {
        if (serial !== state.runSerial) return;
        const message = `OpenCode process failed: ${boundedError(error)}`;
        state.runError = message;
        emit({ _tag: "BackendError", message });
      });
      child.once("exit", () => {
        active.exited = true;
      });
      child.once("close", (code, signal) => {
        if (finished) return;
        finished = true;
        active.exited = true;
        if (stdoutBuffer.trim()) {
          handleLine(stdoutBuffer.replace(/\r$/, ""), serial);
        }
        if (state.process === active) state.process = undefined;
        if (!state.activeRun || serial !== state.runSerial) return;

        const partialText =
          state.finalText ||
          state.stepText ||
          state.lastAssistantText ||
          undefined;
        if (state.interruptRequested || state.closing) {
          settleRun({ _tag: "Interrupted", partialText }, serial);
          return;
        }
        const stderr = firstLine(state.stderr);
        if (state.runError || code !== 0 || signal) {
          const detail =
            state.runError ??
            `OpenCode exited (${signal ?? `code ${code ?? "unknown"}`})${stderr ? `: ${stderr}` : ""}`;
          settleRun(
            { _tag: "Failed", errorText: boundedError(detail), partialText },
            serial,
          );
          return;
        }
        if (!state.sawTerminalStep) {
          settleRun(
            {
              _tag: "Failed",
              errorText: "OpenCode exited without a terminal model step",
              partialText,
            },
            serial,
          );
          return;
        }
        settleRun(
          {
            _tag: "Completed",
            finalText: state.finalText || state.lastAssistantText,
          },
          serial,
        );
      });
    }

    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        if (state.closing) return;
        state.closing = true;
        state.pendingPrompts = [];
        if (state.activeRun) state.interruptRequested = true;
        const active = state.process;
        if (active) await terminateChild(active.child, () => active.exited);
        const metaProbe = state.metaProbe;
        if (metaProbe) {
          await terminateChild(metaProbe.child, () => metaProbe.exited);
        }
        if (state.activeRun) {
          settleRun({
            _tag: "Interrupted",
            partialText:
              state.finalText ||
              state.stepText ||
              state.lastAssistantText ||
              undefined,
          });
        }
        state.closed = true;
        Queue.endUnsafe(events);
      }),
    );

    emit({ _tag: "MetaChanged", meta: state.meta });
    startRun(task.prompt);

    return {
      meta: Effect.sync(() => state.meta),
      events: Stream.fromQueue(events),
      send: (text) =>
        Effect.suspend((): Effect.Effect<void, SendError> => {
          if (state.closed) {
            return new SendError({ message: "Subagent session is closed." });
          }
          if (state.activeRun) {
            state.pendingPrompts.push(text);
            emit({ _tag: "QueueChanged", queued: queuedView() });
            return Effect.void;
          }
          return Effect.sync(() => startRun(text));
        }),
      interrupt: Effect.promise(async () => {
        if (state.closed || !state.activeRun) return;
        const serial = state.runSerial;
        state.pendingPrompts = [];
        emit({ _tag: "QueueChanged", queued: [] });
        state.interruptRequested = true;
        const active = state.process;
        if (active) await terminateChild(active.child, () => active.exited);
        if (state.activeRun && serial === state.runSerial) {
          settleRun(
            {
              _tag: "Interrupted",
              partialText:
                state.finalText ||
                state.stepText ||
                state.lastAssistantText ||
                undefined,
            },
            serial,
          );
        }
      }),
    } satisfies SubagentSession;
  });

/** Signal the whole process group so OpenCode tool descendants die with it. */
function killTree(
  child: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals,
) {
  if (process.platform === "win32" && child.pid) {
    try {
      const killer = spawn(
        "taskkill",
        [
          "/pid",
          String(child.pid),
          "/T",
          ...(signal === "SIGKILL" ? ["/F"] : []),
        ],
        { stdio: "ignore", windowsHide: true },
      );
      const killDirect = () => {
        try {
          child.kill(signal);
        } catch {
          // Process may already be gone.
        }
      };
      killer.once("error", killDirect);
      killer.once("exit", (code) => {
        if (code !== 0) killDirect();
      });
      killer.unref();
      return;
    } catch {
      // Fall through to a direct signal when taskkill cannot be launched.
    }
  }
  if (process.platform !== "win32" && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Group may already be gone; fall through to the direct signal.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Process may already be gone.
  }
}

/** SIGTERM is normally enough; the second deadline covers a wedged process. */
function terminateChild(
  child: ChildProcessWithoutNullStreams,
  exited: () => boolean,
) {
  if (exited()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let done = false;
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    let lastTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      if (forceTimer) clearTimeout(forceTimer);
      if (lastTimer) clearTimeout(lastTimer);
      resolve();
    };
    child.once("exit", finish);
    killTree(child, "SIGTERM");
    forceTimer = setTimeout(() => {
      if (!exited()) killTree(child, "SIGKILL");
    }, FORCE_KILL_AFTER_MS);
    lastTimer = setTimeout(finish, FORCE_KILL_AFTER_MS + 500);
  });
}

export const openCodeBackend: SubagentBackend = {
  name: "opencode",
  capabilities: {
    steering: false,
    modelSelection: true,
    reasoningEffort: true,
  },
  available: Effect.sync(() => resolveOpenCodeBinary() !== undefined),
  spawn: makeOpenCodeSession,
};
