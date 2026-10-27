/** All model-facing strings for the subagents tools. */

/** Describes subagent_spawn, including harnesses and the fixed concurrency cap. */
export const SUBAGENT_SPAWN_TOOL_DESCRIPTION =
  "Spawn a background subagent with its own context window. Choose by task: pi for general coding and analysis; claude for coding, review, and analysis through Claude Code when requested; opencode with agent scout for read-only web fetching, search, and deep research; codex for browser debugging, testing, and fixes through Playwright MCP, or image asset generation through its imagegen skill. The OpenCode scout may delegate codebase inspection to its read-only explore subagent. Other children cannot spawn agents or workflows. Children cannot ask the user or see this conversation, so prompts must be self-contained. Fire-and-forget: this returns an id immediately, and the final output is queued back to you unless collected with subagent_wait. Use trusted working directories only. Max 4 outer subagents can run at once.";

/** Adds background subagent delegation to the parent model's available-tools prompt. */
export const SUBAGENT_SPAWN_PROMPT_SNIPPET =
  "Delegate general work to Pi or Claude Code, web research to OpenCode scout, and browser or image work to Codex";

/** Guides the parent model to delegate standalone tasks and avoid unnecessary blocking waits. */
export const SUBAGENT_SPAWN_PROMPT_GUIDELINES = [
  "Use subagent_spawn for self-contained background tasks. Include all context, paths, constraints, and expected output in the child prompt.",
  "Use Pi for general coding, implementation or when no specialist route applies. Use harness claude when the user requests Claude Code; it supports coding, review, and analysis with the installed Claude CLI.",
  "Route web fetching, search, and deep research to OpenCode.Defaults to scout agent .Tell scout to invoke its read-only explore subagent when it needs deeper codebase inspection.",
  "Route browser reproduction, debugging, testing, and fixes to Codex, which has the Playwright MCP server and workspace write access.",
  "Route raster image generation or editing for project assets to Codex and tell it to use the imagegen skill.",
  "After spawning, keep working. Results arrive automatically, so call subagent_wait only when progress depends on the result.",
];

/** Model-facing schema descriptions for subagent_spawn task and execution options. */
export const SUBAGENT_SPAWN_PARAMETER_DESCRIPTIONS = {
  prompt:
    "Task prompt for the subagent. Must be self-contained: include all needed context, file paths, and what to report back.",
  name: "Short human-readable name for this subagent, shown in listings and the UI",
  harness:
    'Harness selection: "pi" for general coding and analysis, "claude" for coding, review, and analysis through Claude Code, "opencode" for read-only web research through scout, or "codex" for browser work through Playwright MCP and image generation through imagegen.',
  workingDir:
    "Trusted working directory for the autonomous child (default: current working directory)",
  agent:
    'Configured OpenCode agent. Only valid with the OpenCode harness, which requires "scout" for orchestrated work.',
  model:
    'Model hint interpreted by the chosen harness. Pi accepts "provider/model-id" or a model id, Codex accepts a model slug, OpenCode accepts "provider/model-id", and Claude Code accepts an alias such as "sonnet" or "opus", or a full model id. Omit for the harness default; Pi inherits the current model.',
  reasoningEffort:
    "Reasoning effort on a shared scale. Pi uses a thinking level, Codex maps to a supported effort, OpenCode uses a model variant, and Claude Code maps off/minimal to low and passes low/medium/high/xhigh/max through. Omit for the harness default; Pi inherits the current level.",
};

/** Builds the subagent_spawn result that tells the parent model how to continue or inspect the child. */
export function buildSubagentSpawnResult(options: {
  id: string;
  title: string;
  harness: string;
  agent?: string;
  modelLabel: string;
  cwd: string;
}) {
  const backend = options.agent
    ? `${options.harness}/${options.agent}`
    : options.harness;
  return (
    `Spawned subagent ${options.id} "${options.title}" (${backend}: ${options.modelLabel}, ${options.cwd}).\n` +
    `It runs in the background. Its result will be delivered to you when it finishes, ` +
    `or use subagent_wait(ids: ["${options.id}"]) to block for it, subagent_cancel to stop it, subagent_check to peek, subagent_list to see all.`
  );
}

/** Describes explicit blocking collection of one or more subagent results. */
export const SUBAGENT_WAIT_TOOL_DESCRIPTION =
  "Block until all listed subagents have settled, then return their final outputs. Prefer letting results arrive automatically; use this only when you need a result before continuing.";

/** Model-facing schema description for the subagent ids to await. */
export const SUBAGENT_WAIT_PARAMETER_DESCRIPTIONS = {
  ids: 'Subagent ids to wait for, e.g. ["sa-1", "sa-2"]',
};

/** Describes aborting running subagents while retaining their partial transcripts. */
export const SUBAGENT_CANCEL_TOOL_DESCRIPTION =
  "Cancel one or more running subagents. This aborts their active work but preserves their partial session transcripts on disk.";

/** Model-facing schema description for the subagent ids to cancel. */
export const SUBAGENT_CANCEL_PARAMETER_DESCRIPTIONS = {
  ids: 'Subagent ids to cancel, e.g. ["sa-1", "sa-2"]',
};

/** Describes nonblocking inspection of a subagent without consuming its result. */
export const SUBAGENT_CHECK_TOOL_DESCRIPTION =
  "Peek at a subagent's status and recent activity without blocking. Does not consume its result.";

/** Model-facing schema description for the subagent id to inspect. */
export const SUBAGENT_CHECK_PARAMETER_DESCRIPTIONS = {
  id: "Subagent id",
};

/** Describes listing all tracked running and settled subagents. */
export const SUBAGENT_LIST_TOOL_DESCRIPTION =
  "List all subagents (running and finished) with their harness and status.";

/** Builds the child completion/failure wrapper injected into the parent model's context. */
export function buildSubagentResultMessage(options: {
  id: string;
  title: string;
  status: "running" | "done" | "error";
  errorText?: string;
  output: string;
}) {
  const verb = options.status === "error" ? "failed" : "finished";
  let text = `Subagent ${options.id} "${options.title}" ${verb}.`;
  if (options.errorText) text += `\nError: ${options.errorText}`;
  text += `\n\n${options.output}`;
  return text;
}
