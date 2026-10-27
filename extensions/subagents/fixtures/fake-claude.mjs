#!/usr/bin/env node
// Deterministic Claude stream-json peer. Never contacts a model or reads auth.
import fs from "node:fs";
import { spawn } from "node:child_process";

let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;
prompt = prompt.trim();
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CLAUDE_TEST_CALLS, JSON.stringify({ args, prompt, cwd: process.cwd(), pid: process.pid }) + "\n");
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const session_id = "11111111-2222-4333-8444-555555555555";
emit({ type: "system", subtype: "init", session_id, model: "claude-test-model" });
if (prompt === "hang" || prompt === "descendant") {
  if (prompt === "descendant") {
    const descendant = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"], { stdio: ["ignore", "pipe", "ignore"] });
    await new Promise((resolve) => descendant.stdout.once("data", resolve));
    fs.writeFileSync(process.env.CLAUDE_TEST_DESCENDANT, String(descendant.pid));
    process.on("SIGTERM", () => process.exit(0));
  }
  emit({ type: "assistant", message: { content: [{ type: "text", text: "partial answer" }] } });
  setInterval(() => {}, 1000);
} else if (prompt === "malformed") {
  process.stdout.write("not json\n");
} else if (prompt === "oversized" || prompt === "oversized-line") {
  process.stdout.write("x".repeat(4 * 1024 * 1024 + 128) + (prompt === "oversized-line" ? "\n" : ""));
} else if (prompt === "missing-result") {
  emit({ type: "assistant", message: { content: [{ type: "text", text: "incomplete" }] } });
} else if (prompt === "failure") {
  emit({ type: "result", subtype: "error_during_execution", is_error: true, session_id, errors: ["test authentication failure"] });
} else if (prompt === "nonzero") {
  emit({ type: "result", subtype: "success", is_error: false, session_id, result: "not a success" });
  process.stderr.write("native process failure\n");
  process.exitCode = 7;
} else {
  if (prompt === "delayed") await new Promise((resolve) => setTimeout(resolve, 120));
  emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "checking" } } });
  emit({ type: "assistant", message: { content: [{ type: "thinking", thinking: "checking" }, { type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "example.ts" } }] } });
  emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool-1", content: [{ type: "text", text: "file contents" }], is_error: false }] } });
  emit({ type: "assistant", parent_tool_use_id: "nested-tool", message: { content: [{ type: "text", text: "ignore nested output" }] } });
  const text = args.includes("--resume") ? `continued: ${prompt}` : `hello claude: ${prompt} ✓`;
  // Split a UTF-8 code point and protocol frame across writes.
  const delta = Buffer.from(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } }) + "\n");
  const split = delta.indexOf(Buffer.from("✓")) + 1;
  process.stdout.write(delta.subarray(0, split));
  await new Promise((resolve) => setTimeout(resolve, 5));
  process.stdout.write(delta.subarray(split));
  emit({ type: "assistant", message: { model: "claude-test-model", content: [{ type: "text", text }], usage: { input_tokens: 200, cache_read_input_tokens: 40, cache_creation_input_tokens: 20, output_tokens: 15 } } });
  // Deliberately no trailing newline on the last frame.
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id, result: text, usage: { input_tokens: 999999 }, modelUsage: { "claude-test-model": { contextWindow: 200000 } } }));
}
