# Guidance for AI Agents

This repository contains Claude Code / Pi plugins and skills.

## Before writing or editing evals

**Read [`EVALS.md`](EVALS.md) in full first.** It defines the required eval
dataset (10–15 distinct cases per skill/plugin), taxonomy (positive:
explicit/implicit; negative; different situations), the exact
`## Scenario: <name>` / `**Prompt**:` / `**Expected behaviors**:` format
compatible with `evals/runner/judge.py`, SKILL.md/description size limits
with sources, and submission rules (`evals/<plugin>/scenarios.md`).

Do not invent a different scenario format or skip negative/implicit cases.

## Other contributor docs

- [`CONTRIBUTING.md`](CONTRIBUTING.md) — plugin structure, SKILL.md
  frontmatter rules, quality bar, security requirements, and PR process.
- [`PI.md`](PI.md) — Pi configuration, packages, extensions, and how Pi
  exposes skills/context.

## Validation

Run before submitting:

```bash
python3 evals/runner/validate.py plugins/<plugin>
python3 evals/runner/validate.py --all
./scripts/evals --dry-run <plugin>
./scripts/evals <plugin>          # full LLM-judge run (sources ~/.secrets if needed)
./scripts/evals --all             # all plugins with evals/<plugin>/scenarios.md
```

`validate.py` enforces SKILL.md size limits (≤500 lines, ≤5000 estimated
tokens) and description limits (≤1024 chars / ≤256 estimated tokens), plus
schema and security checks.
