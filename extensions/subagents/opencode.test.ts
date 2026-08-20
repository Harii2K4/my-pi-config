import assert from "node:assert/strict";
import * as fs from "node:fs";
import test from "node:test";
import { Effect } from "effect";
import { openCodeBackend } from "./src/backends/opencode.ts";
import type { ParentContext, SpawnTask } from "./src/domain.ts";
import { SubagentManager } from "./src/manager.ts";
import { createSubagentRuntime, runTool } from "./src/runtime.ts";

const parent: ParentContext = {
  parentCwd: process.cwd(),
  projectTrusted: false,
};

function task(prompt: string): SpawnTask {
  return {
    prompt,
    title: "live OpenCode test",
    cwd: process.cwd(),
    parent,
  };
}

function deadline<A>(operation: Promise<A>, timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Live OpenCode test exceeded ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  return Promise.race([operation, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function openCodeAvailable() {
  return Effect.runPromise(openCodeBackend.available);
}

test(
  "OpenCode backend completes a live manager run",
  { timeout: 75_000 },
  async (t) => {
    if (!(await openCodeAvailable())) {
      t.skip("opencode executable is unavailable");
      return;
    }

    const runtime = createSubagentRuntime();
    try {
      const manager = await runtime.runPromise(SubagentManager);
      const spawned = await runTool(
        runtime,
        manager.spawn("opencode", {
          ...task(
            "Use websearch to find the official OpenCode docs URL. Then invoke explore with medium thoroughness to find where BACKEND_NAMES is defined in this repository. Report both results.",
          ),
          agent: "scout",
        }),
      );

      await deadline(runTool(runtime, manager.waitFor([spawned.id])), 60_000);
      const done = manager.view.get(spawned.id);
      assert.equal(done?.status, "done");
      assert.match(done?.finalText ?? "", /opencode\.ai\/docs/i);
      assert.match(done?.finalText ?? "", /src\/domain\.ts/i);
      const toolNames = done?.transcript
        .filter((item) => item.kind === "toolResult")
        .map((item) => item.name);
      assert.equal(toolNames?.includes("websearch"), true);
      assert.equal(toolNames?.includes("task"), true);
      assert.equal(done?.meta.backend, "opencode");
      assert.equal(done?.meta.agentLabel, "scout");
      const nativeSessionId = done?.meta.nativeSessionId;
      assert.ok(nativeSessionId);
      assert.ok(done?.meta.sessionFilePath);
      assert.equal(fs.existsSync(done?.meta.sessionFilePath ?? ""), true);

      await runTool(
        runtime,
        manager.send(spawned.id, "Reply with exactly: continued opencode"),
      );
      while (manager.view.get(spawned.id)?.status !== "running") {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await deadline(runTool(runtime, manager.waitFor([spawned.id])), 60_000);
      const continued = manager.view.get(spawned.id);
      assert.equal(continued?.status, "done");
      assert.match(continued?.finalText ?? "", /continued opencode/i);
      assert.equal(continued?.meta.nativeSessionId, nativeSessionId);
    } finally {
      await runtime.dispose();
    }
  },
);

test(
  "OpenCode backend rejects an unknown configured agent",
  { timeout: 20_000 },
  async (t) => {
    if (!(await openCodeAvailable())) {
      t.skip("opencode executable is unavailable");
      return;
    }

    const runtime = createSubagentRuntime();
    try {
      const manager = await runtime.runPromise(SubagentManager);
      await assert.rejects(
        runTool(
          runtime,
          manager.spawn("opencode", {
            ...task("This run must not start."),
            agent: "definitely-not-an-opencode-agent",
          }),
        ),
        /OpenCode agent .* is unavailable/,
      );
    } finally {
      await runtime.dispose();
    }
  },
);

test(
  "OpenCode backend interrupt settles a live manager run",
  { timeout: 30_000 },
  async (t) => {
    if (!(await openCodeAvailable())) {
      t.skip("opencode executable is unavailable");
      return;
    }

    const runtime = createSubagentRuntime();
    try {
      const manager = await runtime.runPromise(SubagentManager);
      const spawned = await runTool(
        runtime,
        manager.spawn("opencode", {
          ...task(
            "Conduct deep web research using at least twenty sources, then report every finding.",
          ),
          agent: "scout",
        }),
      );

      await new Promise((resolve) => setTimeout(resolve, 250));
      const result = await deadline(
        runTool(runtime, manager.cancel([spawned.id])),
        10_000,
      );
      assert.equal(result[0]?.cancelled, true);
      assert.equal(manager.view.get(spawned.id)?.status, "error");
      assert.equal(manager.view.get(spawned.id)?.errorText, "Run was aborted");
    } finally {
      await runtime.dispose();
    }
  },
);
