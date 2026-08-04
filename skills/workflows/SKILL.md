---
name: workflows
description: Use when the user asks for ultracode, a workflow, or multi-agent orchestration.
---

# Workflows

A workflow is a sandboxed JavaScript plan written by the parent agent. It coordinates isolated child agents across ordered phases, runs independent tasks in parallel, and combines their results into a final output.

Before writing a workflow, run `pi --list-models`. Use only listed models and prefer `provider/model-id`.

## Model selection

- With no `model`, `provider`, or `effort` options, `agent()` inherits the parent thread's active model and reasoning effort.
- Prefer smaller, cheaper listed models for discovery, extraction, classification, and other simple tasks .
- Use `openai-codex/gpt-5.6-sol` for coding, debugging, or synthesis when a stronger model is justified; it is not the default for every task.
- Use `minimal` or `low` for discovery and extraction.
- Use `medium` for review, summarization, and simple implementation.
- Use `high` for difficult implementation, debugging, architecture, and verification.
- Use `xhigh` only for unusually difficult work.
- **Important:** Never use `max` reasoning.
- Do not use Anthropic models.
- Inherit the parent model when there is no clear benefit from an override.

## Workflow rules

- Give each child a self-contained prompt with paths, constraints, and expected output.
- Use phases for dependent work and `parallel()` only for independent tasks.
- Use `schema` when later steps consume or branch on an agent's result.
- Always check `result.ok` before using `output` or `structured`.
- Keep concurrency at 4 or less and avoid unnecessary agents.
- If an explicit model fails, retry with the inherited parent model when useful.
