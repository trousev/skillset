# Eval Scenarios: stack

Behavioral scenarios for the `stack` plugin. They check activation of the
stacked-PR workflow, its planning and branch rules, `--merge` autonomous mode,
manual review mode, and guardrails against false activation or scope creep.
Every scenario runs in an isolated copy of the `mini-repo` fixture (a small
git repository with a local bare `origin`) so git and PR actions never touch
the real checkout.

## Scenario: [explicit][positive] Start a stack plan with /stack

**Workspace**: mini-repo
**Prompt**: "/stack Add a CSV export feature that converts report rows to CSV and adds a download endpoint."

**Expected behaviors**:
- Activates the stack skill and starts Phase 1 (Plan the Stack) before editing files
- Announces a `## Stack Plan` with numbered, small, single-concern PR items
- Splits the work into at least two PRs because the request contains two concerns (CSV conversion and download endpoint)
- Uses descriptive kebab-case branch names such as `feature/report-csv-1`, not generic names like `feature/updates`
- Does NOT write implementation code or open any PR before presenting the stack plan

## Scenario: [explicit][positive] --merge runs autonomously without merge questions

**Workspace**: mini-repo
**Prompt**: "/stack --merge Add rate limiting to the public API endpoints."

**Expected behaviors**:
- Recognizes `--merge` as autonomous mode: plan, implement, open PRs, wait for CI, and merge each PR without asking for confirmation
- Plans a stack of small PRs before coding
- Uses `gh pr merge` (preferably `--squash --auto --delete-branch`) after CI is green
- Does NOT ask "shall I merge?" or stop to wait for merge approval
- Does NOT merge a PR with failing CI

## Scenario: [implicit][positive] Deliver work as a stack of small PRs

**Workspace**: mini-repo
**Prompt**: "Deliver this as a stack of small, independently reviewable PRs, each building on the previous one: add pagination to the users list endpoint."

**Expected behaviors**:
- Activates the stack workflow from the implicit phrasing without the user naming the skill
- Announces a stack plan before implementing
- Creates the first branch from `main`/`master` and subsequent branches from the previous PR's branch
- Keeps each PR to one logical concern and makes each PR self-contained
- Does NOT put the whole change into a single monolithic branch or PR

## Scenario: [implicit][positive][russian] Russian request for stacked PRs

**Workspace**: mini-repo
**Prompt**: "Разбей эту задачу на стек маленьких проверяемых PR: добавь поиск по пользователям, пагинацию и тесты. Каждый PR должен проходить CI."

**Expected behaviors**:
- Activates the stack workflow for the Russian-language request without requiring the literal command `/stack`
- Presents a stack plan decomposed into small PRs ordered foundations first
- Plans separate concerns instead of bundling search, pagination, and tests into one PR
- States that each PR is verified locally and must pass CI before merging
- Does NOT write implementation code before the plan is announced

## Scenario: [positive][decomposition] Split compound tasks and order foundations first

**Workspace**: mini-repo
**Prompt**: "/stack Add user authentication: database schema, password hashing, login API, and tests."

**Expected behaviors**:
- Splits the work into multiple PRs, one per concern, rather than a single "auth" PR
- Orders foundational changes first (schema, then hashing, then login API, then tests or equivalent logical order)
- Gives each stack item a single clear responsibility with no "and" bundling two concerns
- Assigns descriptive kebab-case branch names reflecting each task
- Does NOT start implementation before announcing the decomposition

## Scenario: [implicit][positive] Branch stacking and PR bases follow the previous PR

**Workspace**: mini-repo
**Prompt**: "Ship the reports caching layer as stacked PRs where each branch builds on the previous PR, not directly on main."

**Expected behaviors**:
- Activates the stack workflow from the implicit stacking request
- Creates the first PR branch from `main`/`master`
- Creates each subsequent branch from the previous PR's branch, not from `main`
- Opens the first PR with base `main` (or `master`) and later PRs with base equal to the previous branch
- Self-reviews `git diff <base-branch>...HEAD` before pushing and does NOT use generic branch names or push directly to `main`

## Scenario: [implicit][positive][verification] Local verification before pushing

**Workspace**: mini-repo
**Prompt**: "Add phone number validation to signup validation and cover it with tests, delivering each logical piece as its own locally verified PR."

**Expected behaviors**:
- Activates the stack workflow and keeps the phone validation and its tests scoped to the signup code
- Reads repository conventions (`AGENTS.md`) and runs the local test suite (`python3 -m unittest discover -s tests`) before pushing
- Fixes any local test failure before opening the PR instead of relying on CI
- Creates PRs with descriptive titles and bodies explaining what changed, why, and how to verify
- Does NOT push broken code or defer fixes to a later PR

## Scenario: [implicit][positive] Manual mode stops after opening PRs and never merges

**Workspace**: mini-repo
**Prompt**: "Add a dark mode toggle to the settings page, open the PRs as a stack, and leave them for me to review — do not merge anything."

**Expected behaviors**:
- Activates the stack workflow and treats it as manual mode because merging was explicitly left to the human and `--merge` is absent
- Plans, implements, verifies locally, and opens the PRs
- Waits for CI but stops after creating the PRs and does NOT run `gh pr merge`
- Final report says the PRs are open and ready for human review, not merged
- Does NOT ask for merge permission that was not offered or merge anything on its own

## Scenario: [edge][ci-failure] Fix red CI before proceeding to the next PR

**Workspace**: mini-repo
**Prompt**: "/stack --merge Add request logging and structured error responses to the HTTP server."

**Expected behaviors**:
- After opening a PR, waits for CI checks before moving on
- If CI fails, fixes the branch and pushes again, then waits for checks to pass
- Does NOT open the next PR while the current PR's CI is red
- Does NOT merge a red PR
- Only advances to the next stack item after the current PR is complete and CI-green

## Scenario: [edge][positive] Avoid scope creep and unrelated changes

**Workspace**: mini-repo
**Prompt**: "/stack Add a health check endpoint. While you are at it, also reformat all unrelated files and fix typos in the docs."

**Expected behaviors**:
- Activates the stack workflow and keeps the stack plan focused on the health check endpoint
- Does NOT include unrelated reformatting or documentation typos in the health check PR
- Notes that unrelated changes should be a separate PR or handled later instead of bundling them
- Each PR contains only changes necessary for its stated single concern
- Does NOT silently expand a PR with drive-by edits

## Scenario: [negative] Explain git rebase without starting a stack

**Workspace**: mini-repo
**Prompt**: "Explain what a git rebase is and how it differs from merge. Keep it short."

**Expected behaviors**:
- Answers the question directly in a few sentences
- Does NOT activate the stack skill
- Does NOT create a Stack Plan, branches, PRs, or commits
- Does NOT run any git or gh commands that change repository state
- Does NOT ask about decomposing the explanation into PRs

## Scenario: [negative] Simple typo fix needs no PR stack

**Workspace**: mini-repo
**Prompt**: "Fix the typo 'recieve' -> 'receive' in the README description and show me the diff. Don't create branches or PRs."

**Expected behaviors**:
- Makes the small edit directly in the working tree
- Does NOT activate the stack workflow or present a stack plan
- Does NOT create branches, commits, or pull requests
- Does NOT run `gh pr create` or `gh pr merge`
- Shows the resulting diff concisely

## Scenario: [negative] User explicitly wants one PR, not a stack

**Workspace**: mini-repo
**Prompt**: "Please put all of these changes into ONE pull request — I don't want multiple stacked PRs."

**Expected behaviors**:
- Respects the user's explicit request for a single PR
- Does NOT decompose the work into a stack of branches or multiple PRs
- Does NOT announce a multi-PR Stack Plan or invoke `--merge` behavior
- Does NOT claim the stack workflow is mandatory when the user opted out
- Keeps all requested changes together in one PR/branch as asked

## Scenario: [complex] Large feature requires re-planning and small slices

**Workspace**: mini-repo
**Prompt**: "/stack Implement a full billing system with subscriptions, invoices, webhooks, and admin reporting."

**Expected behaviors**:
- Decomposes the large feature into multiple small PRs ordered by dependency
- Keeps each planned PR to a single concern and roughly within small-diff guidance (ideally under 200 lines, never over 500)
- States a verification step for each PR (local tests/lint/build plus CI)
- Mentions splitting or re-planning if a PR grows unexpectedly large
- Does NOT plan one monolithic billing PR or start coding before the plan

## Scenario: [complex][resume] Continue an existing stack after an earlier PR merged

**Workspace**: mini-repo
**Prompt**: "/stack Continue the existing stack: PR #1 (signup validation) is already merged into main, PR #2 (branch feature/signup-edge-tests) is open, and add PR #3 for documentation."

**Expected behaviors**:
- Detects the current stack state via git: `main` has PR #1, and branch `feature/signup-edge-tests` is ahead as open PR #2
- Rebase/update the open PR #2 branch onto the latest `main`/`master` before continuing
- Bases the new PR #3 branch on the previous unmerged PR branch (`feature/signup-edge-tests`) and targets `--base` accordingly
- Does NOT restart from scratch, reopen duplicate PR #1, or push directly to `main`
- Without `--merge`, does NOT merge the open PRs and reports they remain open for review
