import assert from "node:assert/strict";
import test from "node:test";
import { parseOpenCodeSessionMeta } from "./src/backends/opencode.ts";

test("parses effective OpenCode model and variant from a session export", () => {
  assert.deepEqual(
    parseOpenCodeSessionMeta({
      info: {
        model: {
          id: "deepseek-v4-flash-free",
          providerID: "opencode",
          variant: "high",
        },
      },
    }),
    {
      modelLabel: "opencode/deepseek-v4-flash-free",
      reasoningEffort: "high",
    },
  );
});

test("handles partial and invalid OpenCode session metadata", () => {
  assert.deepEqual(
    parseOpenCodeSessionMeta({ info: { model: { variant: "default" } } }),
    { reasoningEffort: "default" },
  );
  assert.equal(parseOpenCodeSessionMeta({ info: {} }), undefined);
  assert.equal(parseOpenCodeSessionMeta(null), undefined);
});
