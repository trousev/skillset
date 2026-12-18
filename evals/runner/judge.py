#!/usr/bin/env python3
"""LLM-as-judge for Claude Code and Pi skill/plugin evals.

Reads an eval scenario, runs the skill/plugin via Claude Code CLI or Pi CLI,
and judges the output using DeepSeek's Anthropic-compatible API.

Usage:
    python3 judge.py --scenario evals/product-planning/scenarios.md --skill product-planning
    python3 judge.py --scenario evals/subagents/scenarios.md --skill subagents --engine pi

Environment:
    DEEPSEEK_API_KEY    DeepSeek API key (required)
    DEEPSEEK_BASE_URL   Defaults to https://api.deepseek.com/anthropic

Exit codes:
    0 - all scenarios passed
    1 - one or more scenarios failed
    2 - configuration error
"""

import glob
import hashlib
import json
import os
import re
import select
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
import urllib.error


# ── Configuration ────────────────────────────────────────────────────────────

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

DEEPSEEK_API_KEY = os.environ.get("DEEPSEEK_API_KEY", "")
DEEPSEEK_BASE_URL = os.environ.get("DEEPSEEK_BASE_URL", "https://api.deepseek.com/anthropic")

# DeepSeek Anthropic-compatible endpoint
MESSAGES_URL = f"{DEEPSEEK_BASE_URL}/v1/messages"

JUDGE_MODEL = os.environ.get("JUDGE_MODEL", "deepseek-v4-flash")
JUDGE_THINKING = os.environ.get("JUDGE_THINKING", "disabled")


# ── Scenario parser ──────────────────────────────────────────────────────────

def parse_scenarios(scenario_file: str) -> list[dict]:
    """Parse eval scenarios from markdown file.

    Expected format:
        ## Scenario: <name>
        **Prompt**: <what the user says>
        **Expected behaviors**:
        - <behavior 1>
        - <behavior 2>

        ## Scenario: <name>
        ...
    """
    scenarios = []
    current = None

    with open(scenario_file, "r") as f:
        for line in f:
            line = line.rstrip()

            # New scenario
            if line.startswith("## Scenario:"):
                if current:
                    scenarios.append(current)
                current = {
                    "name": line.replace("## Scenario:", "").strip(),
                    "prompt": "",
                    "expected": [],
                    "workspace": None,
                    "wait_for_follow_up": False,
                }

            elif current is not None:
                if line.startswith("**Prompt**:"):
                    current["prompt"] = line.replace("**Prompt**:", "").strip()
                elif line.startswith("**Workspace**:") or line.startswith("**Fixture**:"):
                    current["workspace"] = line.split(":", 1)[1].strip()
                elif line.startswith("**WaitForFollowUp**:"):
                    value = line.split(":", 1)[1].strip().lower()
                    current["wait_for_follow_up"] = value in ("1", "true", "yes", "on")
                elif line.startswith("- "):
                    current["expected"].append(line.replace("- ", "").strip())
                elif line.startswith("**Expected") and "**:" in line:
                    # Alternative format: **Expected behavior**: text
                    pass

    if current:
        scenarios.append(current)

    return scenarios


# ── DeepSeek API client ──────────────────────────────────────────────────────

def call_deepseek(system_prompt: str, user_message: str, max_tokens: int = 4096) -> dict:
    """Call the DeepSeek Anthropic-compatible Messages API.

    Returns a dict with extracted ``text``, ``reasoning`` (thinking blocks if
    present), ``stop_reason``, and the raw response. Raises on transport / HTTP
    errors with a readable diagnostic.
    """
    if not DEEPSEEK_API_KEY:
        print("ERROR: DEEPSEEK_API_KEY environment variable is not set", file=sys.stderr)
        sys.exit(2)

    body = {
        "model": JUDGE_MODEL,
        "max_tokens": max_tokens,
        "system": system_prompt,
        "messages": [
            {"role": "user", "content": user_message}
        ],
    }
    if JUDGE_THINKING == "disabled":
        body["thinking"] = {"type": "disabled"}

    data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        MESSAGES_URL,
        data=data,
        headers={
            "Content-Type": "application/json",
            "x-api-key": DEEPSEEK_API_KEY,
            "anthropic-version": "2023-06-01",
        },
        method="POST",
    )

    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            result = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"API HTTP {e.code}: {err_body[:1000]}") from e
    except urllib.error.URLError as e:
        raise RuntimeError(f"API connection error: {e.reason}") from e
    except json.JSONDecodeError as e:
        raise RuntimeError(f"API returned invalid JSON: {e}") from e

    content = result.get("content", [])
    text_parts: list[str] = []
    reasoning_parts: list[str] = []
    if isinstance(content, list):
        for block in content:
            if not isinstance(block, dict):
                continue
            btype = block.get("type")
            if btype == "text" and isinstance(block.get("text"), str):
                text_parts.append(block["text"])
            elif btype in ("thinking", "reasoning") and isinstance(
                block.get("thinking") or block.get("text"), str
            ):
                reasoning_parts.append(block.get("thinking") or block.get("text"))
    elif isinstance(content, str):
        text_parts.append(content)

    # Some OpenAI-compatible responses expose reasoning_content separately.
    if isinstance(result.get("reasoning_content"), str) and result["reasoning_content"]:
        reasoning_parts.append(result["reasoning_content"])

    return {
        "text": "".join(text_parts),
        "reasoning": "".join(reasoning_parts),
        "stop_reason": result.get("stop_reason"),
        "usage": result.get("usage"),
        "raw": result,
    }


def _extract_json_objects(raw: str) -> list[dict]:
    """Find balanced top-level JSON objects inside arbitrary text."""
    objects: list[dict] = []
    n = len(raw)
    i = 0
    while i < n:
        if raw[i] != "{":
            i += 1
            continue
        depth = 0
        in_string = False
        escaped = False
        j = i
        while j < n:
            ch = raw[j]
            if in_string:
                if escaped:
                    escaped = False
                elif ch == "\\":
                    escaped = True
                elif ch == '"':
                    in_string = False
            else:
                if ch == '"':
                    in_string = True
                elif ch == "{":
                    depth += 1
                elif ch == "}":
                    depth -= 1
                    if depth == 0:
                        candidate = raw[i : j + 1]
                        try:
                            obj = json.loads(candidate)
                            if isinstance(obj, dict):
                                objects.append(obj)
                        except json.JSONDecodeError:
                            pass
                        i = j
                        break
            j += 1
        i += 1
    return objects


def parse_judge_json(raw: str) -> dict | None:
    """Robustly extract {"verdict", "reasoning"} from a judge response."""
    if not raw:
        return None

    candidates: list[str] = [raw.strip()]
    # Markdown fenced blocks (```json ... ``` or ``` ... ```)
    for match in re.finditer(r"```(?:json)?\s*(.*?)```", raw, re.DOTALL | re.IGNORECASE):
        candidates.append(match.group(1).strip())

    for candidate in candidates:
        if not candidate:
            continue
        try:
            obj = json.loads(candidate)
            if isinstance(obj, dict) and obj.get("verdict"):
                return obj
        except json.JSONDecodeError:
            pass

    for obj in _extract_json_objects(raw):
        if obj.get("verdict"):
            return obj

    # Last-resort salvage for a JSON response truncated mid-reasoning.
    verdict_match = re.search(r'"verdict"\s*:\s*"(PASS|FAIL)"', raw, re.IGNORECASE)
    if verdict_match:
        reasoning_match = re.search(r'"reasoning"\s*:\s*"(.*)', raw, re.DOTALL)
        reasoning = reasoning_match.group(1).strip() if reasoning_match else ""
        reasoning = reasoning.rstrip('"').replace('\\n', ' ')[:1000]
        return {
            "verdict": verdict_match.group(1).upper(),
            "reasoning": reasoning + (" [judge response was truncated]" if reasoning else " [salvaged from truncated judge response]"),
        }
    return None


# ── Judgment logic ───────────────────────────────────────────────────────────

JUDGE_SYSTEM_PROMPT = """You are an evaluator for coding-agent skills and plugins. Your job is to judge whether an actual agent run meets the expected behaviors defined in an eval scenario.

You will receive:
1. The scenario description (what the user asked)
2. The expected behaviors
3. The actual run, including the agent's final response, any follow-up messages, a tool trace (tool calls with arguments and their results/status), and workspace file changes when available

Important judging rules:
- Treat tool calls and tool results in the tool trace as observed behavior. A final response does not need to repeat arguments that are already visible in the trace (for example, a `subagent` call with `action: "run"` is demonstrated by the CALL/RESULT trace entry).
- Judge against the actual run evidence, not assumptions. Do not invent behavior that is absent from trace, response, follow-ups, or workspace changes.
- Be fair but strict: PASS only when the run clearly demonstrates all expected behaviors; FAIL if one or more expected behaviors are missing, incorrect, or contradicted.

Respond with ONLY a JSON object:
{"verdict": "PASS"|"FAIL", "reasoning": "<one paragraph explaining your judgment>"}"""


def judge_output(scenario: dict, skill_output: str) -> dict:
    """Use LLM to judge whether a skill run meets expectations."""
    user_message = f"""## Scenario
{scenario['name']}

## User Prompt
{scenario['prompt']}

## Expected Behaviors
{chr(10).join(f'- {e}' for e in scenario['expected'])}

## Actual Run
{skill_output[:30000]}

Judge whether the actual run demonstrates all expected behaviors."""

    max_token_attempts = [1024, 2048]
    last_error = "unknown judge error"

    for attempt, max_tokens in enumerate(max_token_attempts, 1):
        try:
            response = call_deepseek(JUDGE_SYSTEM_PROMPT, user_message, max_tokens=max_tokens)
        except Exception as e:
            last_error = f"Judge API call failed: {e}"
            print(f"WARNING: judge attempt {attempt}/{len(max_token_attempts)} failed: {e}", file=sys.stderr)
            if attempt < len(max_token_attempts):
                time.sleep(2)
                continue
            return {"verdict": "FAIL", "reasoning": last_error}

        text = response.get("text", "")
        reasoning = response.get("reasoning", "")
        stop_reason = response.get("stop_reason")
        parsed = parse_judge_json(text)

        if not parsed and not text.strip() and reasoning:
            # If the model only emitted thinking (or hit max_tokens in thinking),
            # only accept an explicitly structured verdict from thinking as a
            # last resort; otherwise retry with a larger token budget.
            parsed = parse_judge_json(reasoning)

        if parsed and str(parsed.get("verdict", "")).upper() in ("PASS", "FAIL"):
            verdict = str(parsed["verdict"]).upper()
            return {
                "verdict": verdict,
                "reasoning": str(parsed.get("reasoning", "")),
            }

        if not text.strip():
            last_error = (
                f"Could not parse judge response: empty text "
                f"(stop_reason={stop_reason!r}, reasoning_chars={len(reasoning)})"
            )
        else:
            last_error = (
                f"Could not parse judge response: {text[:500]!r} "
                f"(stop_reason={stop_reason!r})"
            )
        print(
            f"WARNING: judge attempt {attempt}/{len(max_token_attempts)} "
            f"(max_tokens={max_tokens}): {last_error}",
            file=sys.stderr,
        )
        if attempt < len(max_token_attempts):
            continue

    return {"verdict": "FAIL", "reasoning": last_error}


# ── Plugin discovery / engines ───────────────────────────────────────────────

class PluginConfigError(Exception):
    """Raised when a plugin directory is missing or cannot be loaded."""


def _discover_pi_extensions(plugin_dir: str) -> list[str]:
    """Find Pi extension entry points declared by a plugin directory.

    Supports a package.json with ``pi.extensions`` (string or list), plus the
    conventional ``pi.ts`` / ``index.ts`` / ``index.js`` entry points.
    All manifest entries are returned so multi-extension plugins load fully.
    """
    package_json = os.path.join(plugin_dir, "package.json")
    if os.path.isfile(package_json):
        try:
            with open(package_json, "r", encoding="utf-8") as f:
                meta = json.load(f)
        except (OSError, json.JSONDecodeError) as e:
            raise PluginConfigError(f"Invalid {package_json}: {e}") from e

        pi_meta = meta.get("pi") if isinstance(meta, dict) else None
        declared = pi_meta.get("extensions") if isinstance(pi_meta, dict) else None
        if isinstance(declared, str):
            declared = [declared]
        if isinstance(declared, list) and declared:
            extensions = []
            for entry in declared:
                if not isinstance(entry, str) or not entry.strip():
                    continue
                path = os.path.normpath(os.path.join(plugin_dir, entry))
                if not os.path.exists(path):
                    raise PluginConfigError(f"Pi extension declared in package.json not found: {path}")
                extensions.append(path)
            if extensions:
                return extensions

    for name in ("pi.ts", "index.ts", "index.js", "index.mjs"):
        path = os.path.join(plugin_dir, name)
        if os.path.isfile(path):
            return [path]
    return []


def _discover_agents(plugin_dir: str) -> list[dict]:
    """List markdown agent definitions bundled with a Pi plugin."""
    agents = []
    for path in sorted(glob.glob(os.path.join(plugin_dir, "agents", "*.md"))):
        name = os.path.splitext(os.path.basename(path))[0]
        description = ""
        try:
            with open(path, "r", encoding="utf-8") as f:
                content = f.read()
            match = re.match(r"^---\s*\n(.*?)\n---", content, re.DOTALL)
            if match:
                for line in match.group(1).splitlines():
                    if line.strip().startswith("name:"):
                        value = line.split(":", 1)[1].strip().strip('"\'')
                        if value:
                            name = value
                    elif line.strip().startswith("description:"):
                        description = line.split(":", 1)[1].strip().strip('"\'')
        except OSError:
            continue
        agents.append({"name": name, "path": path, "description": description})
    return agents


def discover_plugin(skill_name: str, engine: str = "auto") -> dict:
    """Detect whether a plugin is Claude-style or Pi-style and collect launch metadata."""
    plugin_dir = os.path.join(REPO_ROOT, "plugins", skill_name)
    if not os.path.isdir(plugin_dir):
        raise PluginConfigError(f"plugin directory not found: {plugin_dir}")

    skill_mds = sorted(glob.glob(os.path.join(plugin_dir, "skills", "*", "SKILL.md")))
    extensions = _discover_pi_extensions(plugin_dir)
    claude_manifest = os.path.exists(os.path.join(plugin_dir, ".claude-plugin", "plugin.json"))
    agents = _discover_agents(plugin_dir)

    if engine == "claude":
        if not skill_mds and not claude_manifest:
            raise PluginConfigError(
                f"{skill_name} has no Claude-style SKILL.md or .claude-plugin manifest"
            )
        resolved = "claude"
    elif engine == "pi":
        if not extensions:
            raise PluginConfigError(
                f"{skill_name} has no Pi extension entry point (package.json pi.extensions, pi.ts, index.ts)"
            )
        resolved = "pi"
    else:  # auto
        if skill_mds:
            resolved = "claude"
        elif extensions:
            resolved = "pi"
        elif claude_manifest:
            resolved = "claude"
        else:
            raise PluginConfigError(
                f"Could not detect plugin type for {skill_name}: no SKILL.md, Pi extension, or .claude-plugin manifest"
            )

    return {
        "skill": skill_name,
        "plugin_dir": plugin_dir,
        "engine": resolved,
        "requested_engine": engine,
        "skill_mds": skill_mds,
        "extensions": extensions,
        "agents": agents,
        "claude_manifest": claude_manifest,
    }


def build_claude_command(plugin_dir: str, prompt: str) -> list[str]:
    return [
        "claude",
        "--plugin-dir", plugin_dir,
        "-p", prompt,
        "--output-format", "text",
        "--max-turns", "15",
    ]


def build_pi_command(extensions: list[str], prompt: str) -> list[str]:
    """Build a non-interactive, isolated Pi invocation for a plugin.

    ``--no-extensions`` prevents globally configured packages (including the
    skillset manager, which would otherwise load enabled plugins a second
    time) from interfering; explicit ``-e`` paths still load with that flag.
    ``--print --mode json`` writes JSONL session events (including tool calls
    and tool results) to stdout, exits after the run, and avoids the TUI.
    """
    cmd = [
        "pi",
        "--print",
        "--mode", "json",
        "--no-session",
        "--no-extensions",
        "--approve",
        "--thinking", os.environ.get("EVAL_THINKING", "off"),
    ]
    for ext in extensions:
        cmd.extend(["--extension", ext])
    cmd.extend(["--", prompt])
    return cmd


def _clip(text: str, max_chars: int) -> str:
    text = str(text)
    if len(text) <= max_chars:
        return text
    return text[:max_chars] + f"... [truncated {len(text) - max_chars} chars]"


def _content_to_text(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for part in content:
            if isinstance(part, str):
                parts.append(part)
            elif isinstance(part, dict):
                if part.get("type") == "text" and isinstance(part.get("text"), str):
                    parts.append(part["text"])
                elif isinstance(part.get("text"), str):
                    parts.append(part["text"])
        return "".join(parts)
    if content is None:
        return ""
    return str(content)


def format_pi_run(raw_stdout: str, stderr: str = "", returncode: int | None = 0) -> str:
    """Turn Pi JSONL events into a compact transcript: final answer + tool trace."""
    events = []
    bad_lines = []
    for line in raw_stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            bad_lines.append(line)
            continue
        if isinstance(obj, dict):
            events.append(obj)

    if not events:
        output = raw_stdout
        if stderr:
            output += "\n" + stderr
        if returncode not in (0, None):
            output += f"\n[EXIT {returncode}]"
        return output

    trace: list[str] = []
    assistant_texts: list[str] = []
    tool_calls: dict[str, str] = {}
    seen_results: set[str] = set()

    for event in events:
        etype = event.get("type")
        if etype == "message_end":
            msg = event.get("message")
            if not isinstance(msg, dict):
                continue
            role = msg.get("role")
            if role == "assistant":
                content = msg.get("content")
                texts = []
                if isinstance(content, list):
                    for part in content:
                        if not isinstance(part, dict):
                            continue
                        ptype = part.get("type")
                        if ptype == "text" and isinstance(part.get("text"), str):
                            texts.append(part["text"])
                        elif ptype == "toolCall":
                            cid = str(part.get("id") or f"call-{len(tool_calls)}")
                            name = str(part.get("name") or "tool")
                            args = part.get("arguments")
                            tool_calls[cid] = name
                            if isinstance(args, str):
                                args_text = args
                            else:
                                try:
                                    args_text = json.dumps(args, ensure_ascii=False)
                                except (TypeError, ValueError):
                                    args_text = str(args)
                            trace.append(f"CALL {name} {_clip(args_text, 1400)}")
                text = "".join(texts).strip()
                if text:
                    assistant_texts.append(text)
            elif role == "toolResult":
                cid = str(msg.get("toolCallId") or "")
                name = str(msg.get("toolName") or tool_calls.get(cid, "tool"))
                text = _content_to_text(msg.get("content"))
                is_error = bool(msg.get("isError"))
                if cid:
                    seen_results.add(cid)
                trace.append(
                    f"RESULT {name}{' [error]' if is_error else ''}: {_clip(text, 3000)}"
                )
            elif role == "custom" or msg.get("customType"):
                text = _content_to_text(msg.get("content"))
                label = msg.get("customType") or role
                trace.append(f"FOLLOW-UP {label}: {_clip(text, 3000)}")
        elif etype == "tool_execution_end":
            cid = str(event.get("toolCallId") or "")
            if cid and cid not in seen_results:
                result = event.get("result")
                content = result.get("content") if isinstance(result, dict) else result
                text = _content_to_text(content)
                name = str(event.get("toolName") or tool_calls.get(cid, "tool"))
                is_error = bool(result.get("isError")) if isinstance(result, dict) else False
                seen_results.add(cid)
                trace.append(
                    f"RESULT {name}{' [error]' if is_error else ''}: {_clip(text, 3000)}"
                )

    parts = ["## Final response"]
    if assistant_texts:
        parts.append("\n\n---\n\n".join(assistant_texts))
    else:
        parts.append("(no assistant text)")

    parts.append("\n## Tool trace")
    if trace:
        parts.extend(f"{idx}. {entry}" for idx, entry in enumerate(trace, 1))
    else:
        parts.append("(no tool calls observed)")

    if stderr.strip():
        parts.append("\n## STDERR\n" + _clip(stderr.strip(), 4000))
    if returncode not in (0, None):
        parts.append(f"\n[EXIT {returncode}]")
    return "\n".join(parts)


def run_pi_rpc(
    extensions: list[str],
    prompt: str,
    cwd: str,
    timeout: int,
) -> str:
    """Run Pi in RPC mode so background completion follow-ups can be observed.

    Sends one prompt, waits for the first agent_settled. If that run started a
    background subagent, keeps reading session events until the follow-up run
    settles (or a bounded follow-up timeout expires), then shuts Pi down.
    """
    cmd = [
        "pi",
        "--mode", "rpc",
        "--no-session",
        "--no-extensions",
        "--approve",
        "--thinking", os.environ.get("EVAL_THINKING", "off"),
    ]
    for ext in extensions:
        cmd.extend(["--extension", ext])

    stderr_tmp = tempfile.TemporaryFile(mode="w+b")
    env = {**os.environ, "PI_SKIP_VERSION_CHECK": "1"}
    # The eval harness may itself run inside a subagent; the top-level eval
    # session must always start at depth 0 for reproducible nesting tests.
    env.pop("SKILLSET_SUBAGENT_DEPTH", None)
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=stderr_tmp,
        cwd=cwd,
        env=env,
    )
    raw_lines: list[str] = []
    timed_out = False
    try:
        assert proc.stdin is not None and proc.stdout is not None
        prompt_cmd = json.dumps({"id": "eval-prompt-1", "type": "prompt", "message": prompt})
        proc.stdin.write(prompt_cmd.encode("utf-8") + b"\n")
        proc.stdin.flush()

        deadline = time.time() + timeout
        settled = 0
        first_settled_at: float | None = None
        follow_up_deadline: float | None = None
        expects_follow_up = False

        while time.time() < deadline:
            now = time.time()
            wait_time = min(1.0, max(0.0, deadline - now))
            ready, _, _ = select.select([proc.stdout], [], [], wait_time)
            if not ready:
                if settled >= 1:
                    if not expects_follow_up:
                        break
                    if follow_up_deadline is not None and time.time() > follow_up_deadline:
                        break
                if proc.poll() is not None:
                    break
                continue

            raw_line = proc.stdout.readline()
            if not raw_line:
                break
            line = raw_line.decode("utf-8", errors="replace")
            raw_lines.append(line)
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            if event.get("type") == "agent_settled":
                settled += 1
                if settled == 1:
                    first_settled_at = time.time()
                    joined = "".join(raw_lines)
                    expects_follow_up = "Started background subagent" in joined
                    if expects_follow_up:
                        follow_up_deadline = first_settled_at + min(180, max(30, timeout - 30))
                    else:
                        break
                else:
                    break
        if time.time() >= deadline:
            timed_out = True
    finally:
        try:
            if proc.stdin:
                proc.stdin.close()
        except OSError:
            pass
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
        stderr_tmp.seek(0)
        stderr = stderr_tmp.read().decode("utf-8", errors="replace")
        stderr_tmp.close()

    output = format_pi_run("".join(raw_lines), stderr, proc.returncode)
    if timed_out:
        output += f"\n[TIMEOUT] Pi RPC run exceeded {timeout}s"
    return output


def snapshot_workspace(root: str) -> dict[str, str]:
    """Hash workspace files (excluding VCS/cache dirs) for change reporting."""
    snapshot: dict[str, str] = {}
    skip_dirs = {".git", "__pycache__", "node_modules", ".mypy_cache", ".pytest_cache"}
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in skip_dirs]
        for filename in filenames:
            path = os.path.join(dirpath, filename)
            rel = os.path.relpath(path, root)
            try:
                with open(path, "rb") as f:
                    snapshot[rel] = hashlib.sha256(f.read()).hexdigest()
            except OSError:
                continue
    return snapshot


def describe_workspace_changes(before: dict[str, str], after: dict[str, str]) -> str:
    added = sorted(set(after) - set(before))
    removed = sorted(set(before) - set(after))
    modified = sorted(
        path for path in (set(before) & set(after)) if before[path] != after[path]
    )
    lines = ["## Workspace changes"]
    for label, paths in (("added", added), ("modified", modified), ("deleted", removed)):
        for path in paths:
            lines.append(f"- {label}: {path}")
    if len(lines) == 1:
        lines.append("(no file changes detected)")
    return "\n".join(lines)


def prepare_workspace(scenario: dict, scenario_file: str) -> tuple[str, dict[str, str]]:
    """Copy a scenario fixture into a temporary workspace and run its setup."""
    fixture = scenario.get("workspace")
    if not fixture:
        raise PluginConfigError("scenario has no workspace fixture")
    fixtures_root = os.path.join(os.path.dirname(os.path.abspath(scenario_file)), "fixtures")
    fixture_dir = os.path.join(fixtures_root, fixture)
    if not os.path.isdir(fixture_dir):
        raise PluginConfigError(f"workspace fixture not found: {fixture_dir}")

    workspace = tempfile.mkdtemp(prefix=f"skill-eval-{fixture}-")
    files_dir = os.path.join(fixture_dir, "files")
    source_root = files_dir if os.path.isdir(files_dir) else fixture_dir
    try:
        for entry in os.listdir(source_root):
            if files_dir == fixture_dir and entry in ("setup.sh", "working"):
                continue
            src = os.path.join(source_root, entry)
            dst = os.path.join(workspace, entry)
            if os.path.isdir(src):
                shutil.copytree(src, dst, symlinks=True)
            else:
                shutil.copy2(src, dst)

        setup_script = os.path.join(fixture_dir, "setup.sh")
        if os.path.isfile(setup_script):
            result = subprocess.run(
                ["bash", setup_script],
                cwd=workspace,
                capture_output=True,
                text=True,
                timeout=60,
            )
            if result.returncode != 0:
                raise PluginConfigError(
                    f"fixture setup failed for {fixture}: "
                    f"{result.stderr.strip() or result.stdout.strip()}"
                )
        return workspace, snapshot_workspace(workspace)
    except Exception:
        shutil.rmtree(workspace, ignore_errors=True)
        raise


def format_plugin_plan(plugin: dict) -> str:
    """Human-readable summary of what dry-run/real execution would launch."""
    lines = [
        f"  Engine: {plugin['engine']}"
        + (f" (requested: {plugin['requested_engine']})" if plugin['requested_engine'] != plugin['engine'] else ""),
        f"  Plugin dir: {plugin['plugin_dir']}",
    ]
    if plugin["engine"] == "pi":
        lines.append("  Extensions:")
        for ext in plugin["extensions"]:
            lines.append(f"    - {ext}")
        if plugin["agents"]:
            lines.append("  Agents:")
            for agent in plugin["agents"]:
                desc = f" — {agent['description']}" if agent.get("description") else ""
                lines.append(f"    - {agent['name']} ({agent['path']}){desc}")
        else:
            lines.append("  Agents: none bundled")
        if plugin["skill_mds"]:
            lines.append("  Skills:")
            for skill_md in plugin["skill_mds"]:
                lines.append(f"    - {skill_md}")
        else:
            lines.append("  Skills: none (Pi extension registers tools/commands directly)")
        lines.append("  Command: pi --print --mode json --no-session --no-extensions --approve"
                     + "".join(f" --extension {e}" for e in plugin["extensions"]) + " -- <prompt>")
    else:
        lines.append("  Skills:")
        for skill_md in plugin["skill_mds"]:
            lines.append(f"    - {skill_md}")
        if not plugin["skill_mds"]:
            lines.append("    (none; using .claude-plugin manifest)")
        lines.append("  Command: claude --plugin-dir <plugin-dir> -p <prompt> --output-format text --max-turns 15")
    return "\n".join(lines)


# ── Skill runner ─────────────────────────────────────────────────────────────

def run_skill(
    skill_name: str,
    prompt: str,
    engine: str = "auto",
    cwd: str | None = None,
    wait_for_follow_up: bool = False,
) -> str:
    """Run a skill/plugin using Claude Code CLI or Pi CLI and capture output."""
    try:
        plugin = discover_plugin(skill_name, engine)
    except PluginConfigError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(2)

    run_cwd = cwd or REPO_ROOT
    timeout = int(os.environ.get("EVAL_TIMEOUT", "120"))

    if plugin["engine"] == "pi":
        try:
            subprocess.run(["pi", "--version"], capture_output=True, timeout=5)
        except (subprocess.TimeoutExpired, FileNotFoundError):
            print("WARNING: 'pi' CLI not found. Running in dry-run mode.", file=sys.stderr)
            return _dry_run_skill(skill_name, prompt, engine)

        try:
            if wait_for_follow_up:
                return run_pi_rpc(plugin["extensions"], prompt, run_cwd, timeout)
            env = {**os.environ, "PI_SKIP_VERSION_CHECK": "1"}
            env.pop("SKILLSET_SUBAGENT_DEPTH", None)
            result = subprocess.run(
                build_pi_command(plugin["extensions"], prompt),
                cwd=run_cwd,
                capture_output=True,
                text=True,
                stdin=subprocess.DEVNULL,
                timeout=timeout,
                env=env,
            )
            return format_pi_run(result.stdout, result.stderr, result.returncode)
        except subprocess.TimeoutExpired:
            return f"[TIMEOUT] Pi skill execution exceeded {timeout} seconds"
        except Exception as e:
            return f"[ERROR] Failed to run Pi skill: {str(e)}"

    # Claude-style plugin
    try:
        subprocess.run(["claude", "--version"], capture_output=True, timeout=5)
    except (subprocess.TimeoutExpired, FileNotFoundError):
        print("WARNING: 'claude' CLI not found. Running in dry-run mode.", file=sys.stderr)
        return _dry_run_skill(skill_name, prompt, engine)

    try:
        result = subprocess.run(
            build_claude_command(plugin["plugin_dir"], prompt),
            cwd=run_cwd,
            capture_output=True,
            text=True,
            stdin=subprocess.DEVNULL,
            timeout=300,  # 5 minutes
            env={**os.environ, "CLAUDE_CODE_SKIP_HOOKS": "1"},
        )
        return result.stdout + "\n" + result.stderr
    except subprocess.TimeoutExpired:
        return "[TIMEOUT] Skill execution exceeded 5 minutes"
    except Exception as e:
        return f"[ERROR] Failed to run skill: {str(e)}"


def _dry_run_skill(skill_name: str, prompt: str, engine: str = "auto") -> str:
    """Return a descriptive placeholder when the configured CLI is unavailable."""
    try:
        plugin = discover_plugin(skill_name, engine)
    except PluginConfigError as e:
        return f"[DRY RUN MODE]\n\nSkill: {skill_name}\nERROR: {e}\n"

    lines = [
        f"[DRY RUN MODE - {plugin['engine']} CLI not available]",
        "",
        f"Skill: {skill_name}",
        f"Prompt: {prompt}",
    ]
    if plugin["engine"] == "pi":
        lines.append(f"Pi extensions: {', '.join(plugin['extensions'])}")
        if plugin["agents"]:
            lines.append("Agents: " + ", ".join(a["name"] for a in plugin["agents"]))
        else:
            lines.append("Agents: none bundled")
    else:
        for skill_md in plugin["skill_mds"]:
            with open(skill_md, "r", encoding="utf-8") as f:
                content = f.read()
            lines.append(f"SKILL.md: {skill_md} ({len(content)} chars)")
        if not plugin["skill_mds"]:
            lines.append("SKILL.md: none (using .claude-plugin manifest)")
    lines.extend([
        "",
        "Plugin structure validated separately via validate.py.",
        f"LLM-based eval requires the '{plugin['engine']}' CLI installed with API access.",
        "",
    ])
    return "\n".join(lines)


# ── Main ─────────────────────────────────────────────────────────────────────

def main():
    import argparse

    parser = argparse.ArgumentParser(description="Run LLM-based evals for a Claude or Pi plugin/skill")
    parser.add_argument("--scenario", required=True, help="Path to scenario markdown file")
    parser.add_argument("--skill", required=True, help="Skill name (plugin directory name)")
    parser.add_argument("--dry-run", action="store_true", help="Parse scenarios and show launch plan without running")
    parser.add_argument(
        "--engine",
        choices=["auto", "claude", "pi"],
        default="auto",
        help="Execution engine: auto-detect (default), Claude Code CLI, or Pi CLI",
    )
    args = parser.parse_args()

    scenarios = parse_scenarios(args.scenario)
    if not scenarios:
        print(f"No scenarios found in {args.scenario}")
        sys.exit(2)

    try:
        plugin = discover_plugin(args.skill, args.engine)
    except PluginConfigError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(2)

    print(f"📋 Found {len(scenarios)} scenario(s) in {args.scenario}")
    print(f"🎯 Testing skill: {args.skill}")
    print(format_plugin_plan(plugin) + "\n")

    passed = 0
    failed = 0

    for i, scenario in enumerate(scenarios, 1):
        print(f"{'─'*60}")
        print(f"Scenario {i}/{len(scenarios)}: {scenario['name']}")
        print(f"  Prompt: {scenario['prompt'][:100]}...")
        print(f"  Expected: {len(scenario['expected'])} behavior(s)")
        if scenario.get("workspace"):
            print(f"  Workspace fixture: {scenario['workspace']}")
        if scenario.get("wait_for_follow_up"):
            print("  Wait for background follow-up: yes")

        if args.dry_run:
            print("  ⏭️  DRY RUN - skipping execution\n")
            continue

        # Run the skill in an isolated copy of the scenario fixture when provided.
        print("  ⏳ Running skill...")
        workspace = None
        before_snapshot = None
        try:
            if scenario.get("workspace"):
                try:
                    workspace, before_snapshot = prepare_workspace(scenario, args.scenario)
                except PluginConfigError as e:
                    output = f"[FIXTURE ERROR] {e}"
                else:
                    output = run_skill(
                        args.skill,
                        scenario["prompt"],
                        args.engine,
                        cwd=workspace,
                        wait_for_follow_up=bool(scenario.get("wait_for_follow_up")),
                    )
                    output += "\n\n" + describe_workspace_changes(
                        before_snapshot, snapshot_workspace(workspace)
                    )
            else:
                output = run_skill(
                    args.skill,
                    scenario["prompt"],
                    args.engine,
                    wait_for_follow_up=bool(scenario.get("wait_for_follow_up")),
                )
        finally:
            if workspace:
                shutil.rmtree(workspace, ignore_errors=True)
        print(f"  Output: {len(output)} chars")

        # Judge the output
        print("  ⚖️  Judging...")
        verdict = judge_output(scenario, output)
        print(f"  Verdict: {verdict.get('verdict', 'FAIL')}")
        print(f"  Reason: {verdict.get('reasoning', 'N/A')[:1000]}")

        if verdict.get("verdict") == "PASS":
            passed += 1
        else:
            failed += 1


    print(f"\n{'='*60}")
    print(f"Results: {passed} passed, {failed} failed, {len(scenarios)} total")
    print(f"{'='*60}")

    if failed > 0:
        sys.exit(1)
    else:
        print("🎉 All scenarios passed!")
        sys.exit(0)


if __name__ == "__main__":
    main()
