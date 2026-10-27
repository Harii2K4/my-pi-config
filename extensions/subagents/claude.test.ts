import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { Effect } from "effect";
import { buildClaudeArgs, claudeBackend, mapClaudeEffort, parseClaudeUsage } from "./src/backends/claude.ts";
import type { SpawnTask } from "./src/domain.ts";
import { SubagentManager } from "./src/manager.ts";
import { createSubagentRuntime, runTool } from "./src/runtime.ts";

const task = (prompt: string, cwd: string): SpawnTask => ({
  prompt, title: "Claude adapter test", cwd,
  parent: { parentCwd: cwd, projectTrusted: true },
});

async function until(predicate: () => boolean, timeout = 6000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for test condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    // An orphan can remain a zombie until the system reaps it.
    if (process.platform === "linux") {
      return fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.[0] !== "Z";
    }
    return true;
  } catch { return false; }
}

test("Claude effort mapping and permissions are explicit", () => {
  assert.equal(mapClaudeEffort(undefined), undefined);
  for (const effort of ["off", "minimal"] as const) assert.equal(mapClaudeEffort(effort), "low");
  for (const effort of ["low", "medium", "high", "xhigh", "max"] as const) assert.equal(mapClaudeEffort(effort), effort);
  const args = buildClaudeArgs(task("prompt", process.cwd()));
  const denied = args[args.indexOf("--disallowedTools") + 1]!.split(",");
  for (const tool of ["Agent", "Task", "AskUserQuestion", "EnterPlanMode", "ExitPlanMode"]) assert.ok(denied.includes(tool));
  assert.equal(parseClaudeUsage(undefined), undefined);
  assert.equal(parseClaudeUsage({}), undefined);
  assert.equal(parseClaudeUsage({ input_tokens: 8, cache_read_input_tokens: 12, output_tokens: 3 }), 23);
});

test("Claude Code adapter with a local protocol peer", { timeout: 45000, skip: process.platform === "win32" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-claude-test-"));
  const calls = path.join(dir, "calls.jsonl");
  const descendantFile = path.join(dir, "descendant.pid");
  const saved = { PATH: process.env.PATH, CLAUDE_TEST_CALLS: process.env.CLAUDE_TEST_CALLS, CLAUDE_TEST_DESCENDANT: process.env.CLAUDE_TEST_DESCENDANT };
  fs.copyFileSync(new URL("./fixtures/fake-claude.mjs", import.meta.url), path.join(dir, "claude"));
  fs.chmodSync(path.join(dir, "claude"), 0o700);
  process.env.PATH = `${dir}${path.delimiter}${saved.PATH ?? ""}`;
  process.env.CLAUDE_TEST_CALLS = calls;
  process.env.CLAUDE_TEST_DESCENDANT = descendantFile;
  const invocations = (): { args: string[]; prompt: string; cwd: string; pid: number }[] =>
    fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  const transcripts = new Set<string>();

  async function withManager(body: (runtime: ReturnType<typeof createSubagentRuntime>, manager: Awaited<ReturnType<typeof getManager>>) => Promise<void>) {
    const runtime = createSubagentRuntime();
    const manager = await getManager(runtime);
    try { await body(runtime, manager); }
    finally {
      for (const snap of manager.view.list()) if (snap.meta.sessionFilePath) transcripts.add(snap.meta.sessionFilePath);
      await runtime.dispose();
    }
  }
  function getManager(runtime: ReturnType<typeof createSubagentRuntime>) { return runtime.runPromise(SubagentManager); }

  try {
    assert.equal(await Effect.runPromise(claudeBackend.available), true);
    await t.test("registered backend translates streams, tools, metadata, usage, and resumes", async () => {
      await withManager(async (runtime, manager) => {
        const snap = await runTool(runtime, manager.spawn("claude", { ...task("first", dir), model: "sonnet", reasoningEffort: "minimal" }));
        await runTool(runtime, manager.waitFor([snap.id]));
        const done = manager.view.get(snap.id)!;
        assert.equal(done.status, "done");
        assert.equal(done.finalText, "hello claude: first ✓");
        assert.equal(done.meta.backend, "claude");
        assert.equal(done.meta.modelLabel, "claude-test-model");
        assert.equal(done.meta.reasoningEffort, "low");
        assert.equal(done.usage.tokens, 275);
        assert.equal(done.usage.contextWindow, 200000);
        assert.ok(done.meta.nativeSessionId);
        assert.ok(done.meta.sessionFilePath);
        assert.equal(fs.statSync(done.meta.sessionFilePath).mode & 0o777, 0o600);
        assert.match(fs.readFileSync(done.meta.sessionFilePath, "utf8"), /hello claude/);
        const text = done.transcript.flatMap((item) => item.kind === "assistant" ? item.parts.filter((part) => part.type === "text").map((part) => part.text) : []);
        assert.deepEqual(text, ["hello claude: first ✓"]);
        assert.ok(done.transcript.some((item) => item.kind === "toolResult" && item.toolId === "tool-1" && item.name === "Read" && !item.isError && item.outputPreview?.includes("file contents")));
        const first = invocations().at(-1)!;
        assert.equal(first.cwd, dir);
        assert.equal(first.args[first.args.indexOf("--model") + 1], "sonnet");
        assert.equal(first.args[first.args.indexOf("--effort") + 1], "low");
        assert.equal(first.args[first.args.indexOf("--permission-mode") + 1], "acceptEdits");
        assert.equal(first.args[first.args.indexOf("--permission-prompts") + 1], "none");
        assert.ok(!first.args.includes("--dangerously-skip-permissions"));
        assert.ok(first.args.includes("--disallowedTools"));
        const nativeId = done.meta.nativeSessionId;
        await runTool(runtime, manager.send(snap.id, "second"));
        await runTool(runtime, manager.waitFor([snap.id]));
        assert.equal(manager.view.get(snap.id)?.finalText, "continued: second");
        const resumed = invocations().at(-1)!;
        assert.equal(resumed.args[resumed.args.indexOf("--resume") + 1], nativeId);
      });
    });

    await t.test("busy sends queue and preserve native defaults", async () => {
      await withManager(async (runtime, manager) => {
        const snap = await runTool(runtime, manager.spawn("claude", task("delayed", dir)));
        await runTool(runtime, manager.send(snap.id, "queued"));
        await until(() => manager.view.get(snap.id)?.finalText === "continued: queued");
        assert.equal(manager.view.get(snap.id)?.status, "done");
        assert.deepEqual(manager.view.get(snap.id)?.queued, []);
        const args = invocations().at(-1)!.args;
        assert.ok(!args.includes("--model"));
        assert.ok(!args.includes("--effort"));
      });
    });

    await t.test("untrusted cwd is rejected before invoking Claude", async () => {
      await withManager(async (runtime, manager) => {
        const before = invocations().length;
        await assert.rejects(runTool(runtime, manager.spawn("claude", { ...task("first", dir), parent: { parentCwd: dir, projectTrusted: false } })), /trust/i);
        assert.equal(invocations().length, before);
      });
    });

    for (const prompt of ["failure", "missing-result", "nonzero", "malformed", "oversized", "oversized-line"]) {
      await t.test(`${prompt} fails rather than reporting success`, async () => {
        await withManager(async (runtime, manager) => {
          const snap = await runTool(runtime, manager.spawn("claude", task(prompt, dir)));
          await runTool(runtime, manager.waitFor([snap.id]));
          const done = manager.view.get(snap.id)!;
          assert.equal(done.status, "error");
          assert.ok(done.errorText);
          if (prompt === "failure") assert.match(done.errorText!, /test authentication failure/);
        });
      });
    }

    await t.test("cancellation clears queued prompts and preserves partial output", async () => {
      await withManager(async (runtime, manager) => {
        const snap = await runTool(runtime, manager.spawn("claude", task("hang", dir)));
        await until(() => manager.view.get(snap.id)?.transcript.some((item) => item.kind === "assistant") === true);
        await runTool(runtime, manager.send(snap.id, "must-not-run"));
        const results = await runTool(runtime, manager.cancel([snap.id]));
        assert.equal(results[0]?.cancelled, true);
        assert.equal(manager.view.get(snap.id)?.errorText, "Run was aborted");
        assert.equal(manager.view.get(snap.id)?.finalText, "partial answer");
        assert.deepEqual(manager.view.get(snap.id)?.queued, []);
        assert.ok(!invocations().some((call) => call.prompt === "must-not-run"));
      });
    });

    await t.test("scope disposal kills descendants even after the leader exits", async () => {
      let descendant = 0;
      try {
        await withManager(async (runtime, manager) => {
          await runTool(runtime, manager.spawn("claude", task("descendant", dir)));
          await until(() => fs.existsSync(descendantFile));
          descendant = Number(fs.readFileSync(descendantFile, "utf8"));
          assert.ok(alive(descendant));
        });
        await until(() => !alive(descendant));
      } finally {
        if (descendant && alive(descendant)) process.kill(descendant, "SIGKILL");
      }
    });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const file of transcripts) {
      fs.rmSync(file, { force: true });
      // The adapter uses a private, one-session temp directory.
      try { fs.rmdirSync(path.dirname(file)); } catch { /* keep nonempty directories */ }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
