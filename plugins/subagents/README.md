# Subagents

Background subagents for Pi. Each subagent runs in its own `pi` process with an isolated context window, works in the background, and delivers its result back to the main agent when it finishes.

## Usage

Enable the plugin with `/skillset enable subagents`. The main agent gets a `subagent` tool:

- `action: "run"` — start a subagent; background by default. Background runs never block: after starting one, the agent does not wait or block — it either continues with other useful work or ends its turn with a brief status/answer for the user (including the agent's id and name). Set `background: false` only when the task explicitly requires waiting for the result in the same turn.
- `action: "status"` — list tasks or show one task by `id`.
- `action: "result"` — fetch a task's full output by `id`.
- `action: "stop"` — cancel a running task by `id`.

Example prompts:

```text
Use a scout subagent to map the auth flow.
Run a reviewer in the background on the current diff.
```

Completion notifications arrive automatically as a follow-up message with the subagent's final report. The full output stays available through `subagent` action `result`.

Waiting or polling for a background subagent is forbidden: the main agent must not call `status`/`result` repeatedly on a still-running task, nor use `sleep`, polling, or shell waits to block until it finishes. The result is delivered by the follow-up notification; the main agent must not request `result` for a running task on its own initiative and should read it after the completion notification arrives (or once `status` shows the task is already completed). A single `status` call (e.g. listing tasks or checking one id) or a single `result` call in direct response to an explicit user request or for an unknown task id is allowed. Foreground waiting is explicit: use `background: false` only when the task explicitly requires waiting for the result in the same turn.

While tasks exist, a compact status widget is shown below the editor:

```text
✓ 50к/1000к 0:13 $0.02 doing good stuff...
○ 12к/200к 0:04 $0.00 → bash rg foo
```

The icon is `✓` when done, `○` while running (`✗` on failure/stop); the rest is context tokens/window, elapsed time, spend, and the last assistant text or tool call clipped to 40 chars. Up to 5 latest tasks are shown, with running tasks kept visible.

## Agents

Built-in agents: `general` (default), `scout`, `worker`, `reviewer`.

Additional agents are markdown files with YAML frontmatter:

```markdown
---
name: my-agent
description: What this agent does and when to use it.
tools: read, grep, find, ls, bash
model: provider/model-id
---

System prompt for the agent.
```

Locations:

- Built-in: `plugins/subagents/agents/*.md`
- User: `~/.pi/agent/agents/*.md` (overrides built-in by name)
- Project: `.pi/agents/*.md` (loaded only when the project is trusted; overrides user)

If `model` is omitted, the subagent inherits the parent session's model and thinking level. If `tools` is omitted, it keeps Pi's default tools. Nested subagents are capped at depth 3.

## Notes

- Subagents do not see the parent conversation; the `task` you pass is their entire handoff.
- Only the final report is sent to the main context (capped at ~6k chars), with the rest available on demand.
- Subagent token usage is added to the session totals via `pi.appendUsage`.
- Running subagents are stopped when the session shuts down or reloads. No persistence across restarts.

## License

MIT
