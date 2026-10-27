import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { SubagentManager } from "./src/manager.ts";
import { createSubagentRuntime, runTool } from "./src/runtime.ts";

test("Claude Code completes and resumes a native session", {
  skip: process.env.PI_CLAUDE_LIVE_TEST !== "1",
  timeout: 90000,
}, async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-claude-live-"));
  const runtime = createSubagentRuntime();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 80000);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const snap = await runTool(runtime, manager.spawn("claude", {
      prompt: "Do not use any tools. Remember the token lilac-otter-731. Reply with exactly: hello claude",
      title: "Claude live smoke test", cwd,
      parent: { parentCwd: cwd, projectTrusted: true },
    }), { signal: controller.signal });
    await runTool(runtime, manager.waitFor([snap.id]), { signal: controller.signal });
    const done = manager.view.get(snap.id)!;
    assert.equal(done.status, "done", done.errorText);
    assert.match(done.finalText, /hello claude/i);
    assert.ok(done.meta.nativeSessionId);
    assert.ok(done.meta.sessionFilePath);
    const nativeId = done.meta.nativeSessionId;
    await runTool(runtime, manager.send(snap.id, "Do not use any tools. What token did I ask you to remember? Reply with only that token."), { signal: controller.signal });
    await runTool(runtime, manager.waitFor([snap.id]), { signal: controller.signal });
    const resumed = manager.view.get(snap.id)!;
    assert.equal(resumed.status, "done", resumed.errorText);
    assert.match(resumed.finalText, /lilac-otter-731/);
    assert.equal(resumed.meta.nativeSessionId, nativeId);
  } finally {
    clearTimeout(timeout);
    await runtime.dispose();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
