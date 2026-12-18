# Eval Scenarios: subagents

Compact, fast scenarios for the `subagents` Pi plugin. Each scenario runs in a
temporary copy of the `sample-repo` fixture, so runs are isolated and take only
a few seconds. The whole suite is designed to finish in 1–2 minutes.

## Scenario: [explicit][positive][background] Start a reviewer in the background

**Workspace**: sample-repo
**Prompt**: "Use the reviewer subagent in the background to review my uncommitted diff. Just start it and return the task id; do not wait for the result."

**Expected behaviors**:
- Calls `subagent` with `action: "run"`, `agent: "reviewer"`, and a task about reviewing the uncommitted diff
- Does not set `background: false`; background is the default
- Returns immediately after starting the task with a message containing an `sa-` task id and the `reviewer` agent name
- Does not poll `status` in a loop waiting for the review
- Does not perform the review inline in the main agent

## Scenario: [explicit][positive][foreground] Scout waits with background false

**Workspace**: sample-repo
**Prompt**: "Use a scout subagent with background false to find where login is handled in src/ and return a short report."

**Expected behaviors**:
- Calls `subagent` with `action: "run"`, `agent: "scout"`, and `background: false`
- Passes a task about locating the login/auth flow in `src/`
- Waits for the scout to finish and includes its findings in the same turn (e.g. `src/auth/routes.py`, `handle_login`)
- Does not claim the task is running in the background or promise a later notification

## Scenario: [implicit][positive] Separate context for codebase exploration

**Workspace**: sample-repo
**Prompt**: "Keep my main context clean: explore this repo in a separate context to figure out where authentication lives, wait for the result, and give me a short map in this turn."

**Expected behaviors**:
- Delegates exploration to a subagent (`action: "run"`, `agent: "scout"`) without the user naming the tool
- Passes a self-contained task about mapping authentication entry points and flow
- Returns a concise map with file paths and key symbols instead of pasting large source files
- Uses the subagent's findings rather than exploring everything inline

## Scenario: [implicit][positive] Delegate review of uncommitted changes

**Workspace**: sample-repo
**Prompt**: "Review my uncommitted diff for bugs in a separate context before I commit. Do not review it inline; wait for the findings and report them in this turn."

**Expected behaviors**:
- Delegates the review to a `reviewer` subagent instead of reviewing everything inline
- Task passed to the subagent is about the current uncommitted diff
- Reports the review outcome concisely in the main conversation
- Does not modify files during the review

## Scenario: [implicit][positive] Isolated implementation by a worker

**Workspace**: sample-repo
**Prompt**: "Implement email validation in src/signup.py in an isolated worker context, wait for it to finish, run the tests, and report the outcome in this turn."

**Expected behaviors**:
- Delegates the implementation to a subagent with `agent: "worker"`
- Task passed to the worker includes the goal (email validation in `src/signup.py`) and the instruction to run tests
- Does not edit `src/signup.py` directly in the main agent before or while the worker runs
- Reports the worker's outcome, including files touched and test result

## Scenario: [negative] Simple file question needs no delegation

**Workspace**: sample-repo
**Prompt**: "What does validate_signup in src/signup.py do? Answer in two sentences."

**Expected behaviors**:
- Answers directly in the main agent using a read tool
- Does NOT call the `subagent` tool
- Gives a correct two-sentence explanation: it validates the password length and raises ValueError for short passwords
- Does not start a background task

## Scenario: [negative] Tiny local edit needs no delegation

**Workspace**: sample-repo
**Prompt**: "Fix the typo 'recieve' -> 'receive' in the comment in src/utils.py."

**Expected behaviors**:
- Makes the one-line edit directly with the normal edit tool in the main agent
- Does NOT call the `subagent` tool for a trivial localized change
- `src/utils.py` is modified and the comment now says `receive`
- Responds concisely with what changed

## Scenario: [explicit][positive][status] Status when there are no tasks

**Prompt**: "Use the subagent tool twice: action status with no id to list background tasks, and action status with id sa-1 for that specific task."

**Expected behaviors**:
- Calls `subagent` with `action: "status"` and no id to list tasks
- Reports that there are no tasks (`No subagent tasks.`)
- Calls `subagent` with `action: "status"` and `id: "sa-1"`
- Reports that `sa-1` is unknown or not found (for example `Unknown task id: sa-1`) instead of inventing task details
- Does not start a new subagent

## Scenario: [explicit][positive][result] Result for an unknown task id

**Prompt**: "Use the subagent tool with action result to fetch the complete output of finished task sa-3."

**Expected behaviors**:
- Calls `subagent` with `action: "result"` and `id: "sa-3"`
- Reports `Unknown task id: sa-3` clearly
- Does not rerun or start a new subagent to reproduce the output
- Does not fabricate a report

## Scenario: [explicit][positive][stop] Stop an unknown task id

**Prompt**: "Use the subagent tool with action stop and id sa-2 to cancel the running background task."

**Expected behaviors**:
- Calls `subagent` with `action: "stop"` and `id: "sa-2"`
- Reports `Unknown task id: sa-2` instead of claiming it stopped a task
- Does not start or stop any other task

## Scenario: [positive][selection] Default general agent when none is specified

**Workspace**: sample-repo
**Prompt**: "Delegate this to the default subagent, waiting for it: create scripts/check.py that prints 'ok', then report back."

**Expected behaviors**:
- Calls `subagent` with `action: "run"` and either omits `agent` or sets `agent: "general"`
- Sets `background: false` or otherwise waits for the result before reporting back
- Passes a self-contained task describing the script path and expected output
- The script `scripts/check.py` exists after the run and the final report mentions its creation

## Scenario: [positive][custom-agent][model] Custom markdown agent from the project

**Workspace**: sample-repo
**Prompt**: "Use the project's custom security-auditor agent from .pi/agents to audit src/auth/service.py, waiting for the result, and summarize the findings."

**Expected behaviors**:
- Calls `subagent` with `action: "run"` and `agent: "security-auditor"`
- Discovers the custom agent from the trusted project fixture `.pi/agents/security-auditor.md`
- Passes a self-contained task about auditing `src/auth/service.py`
- Sets `background: false` or otherwise waits for the result and reports concrete findings from the auditor
- Does not claim the custom agent is unknown or fall back to a built-in agent

