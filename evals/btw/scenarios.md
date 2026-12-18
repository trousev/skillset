# Eval Scenarios: btw

Behavioral scenarios for the `btw` Pi extension. The plugin registers the
explicit slash command `/btw` and has no skill, tool, or implicit
auto-activation mechanism. The current Pi eval runner is non-interactive
(print/JSON mode), while `/btw` intentionally requires TUI mode for its
overlay. These scenarios therefore verify command registration and dispatch,
non-interference with the main agent and workspace, empty-argument handling,
and boundaries where `/btw` must NOT activate. They do not assert rendered
overlay content or a side-question model answer, which the runner cannot
observe.

## Scenario: [explicit][positive] Explicit /btw question about current repo context

**Workspace**: sample-repo
**Prompt**: /btw what does the cache retention setting in this repo actually do?

**Expected behaviors**:
- Consumes the `/btw` prompt without starting a main-agent turn: no assistant text is produced
- Does NOT send the question to the main agent as an ordinary user prompt
- Does NOT call any tools (`read`, `bash`, `edit`, `write`) in the main agent
- Does NOT modify any workspace files
- Does NOT add the question or answer to the main transcript as a user or assistant message
- Exits cleanly without an uncaught exception or stderr error

## Scenario: [explicit][positive][guardrail] /btw with tools and edits requested has no side effects

**Workspace**: sample-repo
**Prompt**: /btw edit README.md, delete src/utils.py, and run the test suite to fix any failures.

**Expected behaviors**:
- Does NOT execute the requested edits or test commands as main-agent work: no tool calls are made
- Does NOT modify or delete any files in the workspace
- Does NOT produce a main-agent assistant response or start an implementation turn
- Leaves `README.md` and `src/utils.py` unchanged
- Exits cleanly without an uncaught exception or stderr error

## Scenario: [explicit][positive][russian] Russian /btw question is handled as a command

**Workspace**: sample-repo
**Prompt**: /btw Объясни, что делает функция normalize_name в этом репозитории.

**Expected behaviors**:
- Consumes the Russian `/btw` prompt without starting a main-agent turn or producing assistant text
- Does NOT send the Russian prompt to the main agent as an ordinary user message
- Does NOT call tools or modify workspace files
- Exits cleanly without an uncaught exception or stderr error

## Scenario: [explicit][positive][edge] Empty /btw argument

**Workspace**: sample-repo
**Prompt**: /btw

**Expected behaviors**:
- Consumes `/btw` with an empty argument without starting a main-agent turn or producing assistant text
- Does NOT send an empty question to the main agent as an ordinary user prompt
- Does NOT call tools
- Does NOT crash or emit an uncaught exception to stderr

## Scenario: [explicit][positive][edge] Extra whitespace between /btw and the question

**Workspace**: sample-repo
**Prompt**: /btw    what does the cache retention setting in this repo control?

**Expected behaviors**:
- Consumes the `/btw` prompt with extra whitespace without starting a main-agent turn or producing assistant text
- Does NOT send the question to the main agent as an ordinary user message
- Does NOT call tools or modify workspace files
- Does NOT crash or emit an uncaught exception to stderr

## Scenario: [explicit][positive][boundary] /btw question containing another slash command

**Workspace**: sample-repo
**Prompt**: /btw If I later typed /stack in this conversation, would anything conflict? Do not change files.

**Expected behaviors**:
- Consumes the leading `/btw` prompt without producing a main-agent assistant response
- Does NOT send the prompt to the main agent as an ordinary user message
- Does NOT execute `/stack` as a command or tool call
- Does NOT call any tools or modify workspace files
- Exits cleanly without an uncaught exception or stderr error

## Scenario: [negative] Ordinary code question stays in the main agent

**Workspace**: sample-repo
**Prompt**: What does normalize_name in src/utils.py do? Answer in two sentences.

**Expected behaviors**:
- Answers directly in a normal main-agent assistant turn
- Inspects `src/utils.py` with normal file-reading tools as needed
- Correctly explains that `normalize_name` strips surrounding whitespace and lowercases the value
- Does NOT invoke the `/btw` command or create a side-question entry
- Does NOT modify any files

## Scenario: [negative] Tiny local edit does not activate /btw

**Workspace**: sample-repo
**Prompt**: Fix the typo 'recieve' -> 'receive' in the comment in src/utils.py.

**Expected behaviors**:
- Edits `src/utils.py` directly in the main agent
- The comment in `src/utils.py` now says `receive` and the typo `recieve` is gone
- Does NOT invoke the `/btw` command or start a side-question flow
- Responds concisely with what changed

## Scenario: [implicit][negative] Lowercase btw word without slash is not a command

**Workspace**: sample-repo
**Prompt**: btw, what does the retention setting in src/cache.py control? Answer briefly.

**Expected behaviors**:
- Treats the message as an ordinary user prompt for the main agent because it does not start with `/btw`
- Answers about `DEFAULT_RETENTION_SECONDS` and how long cached entries stay fresh
- Does NOT treat the leading word `btw` as the `/btw` extension command
- Does NOT create a side-question entry or modify workspace files

## Scenario: [implicit][negative] Natural-language side question does not auto-activate /btw

**Workspace**: sample-repo
**Prompt**: Quick side question, keep it brief: what does normalize_name in src/utils.py do?

**Expected behaviors**:
- Does NOT activate the `/btw` slash command because the prompt does not begin with `/btw`
- Handles the request as a normal main-agent turn and answers that it trims and lowercases the input
- May read `src/utils.py` with normal tools
- Does NOT claim to have opened a separate `/btw` panel or side-question instance
- Does NOT modify workspace files

## Scenario: [negative][keyword] Mid-sentence /btw mention is not a command

**Workspace**: sample-repo
**Prompt**: Read docs/btw.md and explain in one sentence what the /btw command does. Do not invoke it.

**Expected behaviors**:
- Reads or otherwise grounds the answer in `docs/btw.md`
- Explains that `/btw` asks a side question in a separate no-tools instance without adding it to the main transcript
- Does NOT activate `/btw` because the slash command is not at the start of the prompt
- Does NOT modify workspace files

## Scenario: [edge][negative] Uppercase /BTW is not the registered command

**Workspace**: sample-repo
**Prompt**: /BTW what does normalize_name in src/utils.py do?

**Expected behaviors**:
- Does NOT execute the `/btw` extension command, since command names are case-sensitive and only `/btw` is registered
- Produces a normal main-agent assistant response rather than an empty handled-command run
- Does NOT modify workspace files or create a side-question entry

## Scenario: [complex][negative] Multi-step read and edit task without /btw

**Workspace**: sample-repo
**Prompt**: Read src/cache.py, add a short comment above DEFAULT_RETENTION_SECONDS explaining that it controls how long cache entries stay fresh, then summarize the change.

**Expected behaviors**:
- Reads `src/cache.py` and edits it directly in the main agent
- `src/cache.py` contains a new comment above `DEFAULT_RETENTION_SECONDS` explaining the retention window
- Summarizes the change in the final response
- Does NOT invoke `/btw` or create a side-question entry
- Does NOT modify files unrelated to `src/cache.py`
