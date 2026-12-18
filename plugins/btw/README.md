# btw — Side Questions

Ask a quick side question beside the current conversation. `/btw` starts a separate model instance that sees the conversation so far, answers without tools, and never adds the question or answer to the main session context or transcript.

## Usage

Enable the plugin with `/skillset enable btw`, then:

```text
/btw what does the cache retention setting in this repo actually do?
```

An empty argument prints `Usage: /btw <your question>`.

The answer appears in a scrollable overlay with Markdown rendering:

- `↑`/`↓`, `PgUp`/`PgDn`, `Home`/`End`, `k`/`j` — scroll the answer
- `Esc` or `Ctrl+C` — cancel a pending request / close the panel
- `Enter` — close the panel after the answer arrives

Only one `/btw` request can run at a time.

## Behavior

- Builds context from the active session branch, honouring compaction and context edits (`buildSessionProjection()`, which uses `buildContextEntries()`).
- Sends the conversation as chat messages followed by the side question, with a Claude-style side-question system prompt and **no tools**.
- Uses the current session model (`ctx.model`) and passes `cacheRetention` plus the session id to help provider prompt caching.
- Streams the answer into an overlay via `ctx.ui.custom({ overlay: true })`.
- Stores completed side questions as `btw` custom entries via `pi.appendEntry()` (with an expandable entry renderer). Custom entries never participate in LLM context and do not modify the main transcript as messages.
- Records side-question model usage via `pi.appendUsage()` so session stats include the cost.
- Cancels the request when the overlay is closed or the parent agent's abort signal fires.

## Notes

- TUI mode only; the panel cannot be shown in print/JSON/RPC modes.
- `/btw` is an extension command. Whether it can be invoked while the main agent turn is still streaming depends on Pi's command scheduling; if available, the side request runs independently and does not interrupt or extend the main turn.
- History entries are rendered inline in the transcript when expanded; they are never sent back to the model.
