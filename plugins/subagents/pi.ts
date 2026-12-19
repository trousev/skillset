import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONFIG_DIR_NAME,
  getAgentDir,
  parseFrontmatter,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  HerdrStatusController,
  countRunningTasksForGeneration,
  hasRunningTasksForGeneration,
  isHerdrStatusEnabled,
  registerHerdrStatusEvents,
  type HerdrStatusOptions,
  type HerdrWiringApi,
} from "./herdr-status.ts";

const pluginRoot = path.dirname(fileURLToPath(import.meta.url));
const DEPTH_ENV = "SKILLSET_SUBAGENT_DEPTH";
const MAX_DEPTH = 3;
const MAX_RUNNING = 8;
const MAX_TASKS = 50;
const MAX_STORED_CHARS = 200_000;
const MAX_DELIVERED_CHARS = 6_000;
const MAX_DELIVERED_BATCH_CHARS = 12_000;
const MAX_RESULT_CHARS = 12_000;
const DEFAULT_FOLLOW_UP_START_TIMEOUT_MS = 2_000;
const FINISHED_VISIBLE_MS = 30_000;

type AgentSource = "builtin" | "user" | "project";
type TaskStatus = "running" | "completed" | "failed" | "aborted";

interface AgentConfig {
  name: string;
  description: string;
  tools?: string[];
  model?: string;
  systemPrompt: string;
  source: AgentSource;
  filePath?: string;
}

interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}

interface Task {
  id: string;
  generation: number;
  agent: string;
  task: string;
  status: TaskStatus;
  background: boolean;
  notify: boolean;
  startedAt: number;
  endedAt?: number;
  output: string;
  error?: string;
  stderr: string;
  lastActivity?: string;
  turns: number;
  model?: string;
  provider?: string;
  contextWindow: number;
  stopReason?: string;
  usage: Usage;
  proc?: ChildProcess;
  killTimer?: ReturnType<typeof setTimeout>;
  expiryTimer?: ReturnType<typeof setTimeout>;
  stopRequested?: boolean;
  cleanup?: () => void;
  resultRead?: boolean;
  notificationPending?: boolean;
  notificationDelivered?: boolean;
}

const TOOL_ALIASES: Record<string, string> = {
  read: "read",
  write: "write",
  edit: "edit",
  bash: "bash",
  grep: "grep",
  find: "find",
  glob: "find",
  ls: "ls",
};

const GENERAL_AGENT: AgentConfig = {
  name: "general",
  description: "General-purpose Pi agent with all default tools.",
  systemPrompt: "",
  source: "builtin",
};

function zeroUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function parseToolList(value: unknown): string[] | undefined {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  const tools = raw
    .filter((t): t is string => typeof t === "string")
    .map((t) => TOOL_ALIASES[t.trim().toLowerCase()] ?? t.trim().toLowerCase())
    .filter(Boolean);
  return tools.length > 0 ? tools : undefined;
}

function loadAgents(dir: string, source: AgentSource): AgentConfig[] {
  if (!fs.existsSync(dir)) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const agents: AgentConfig[] = [];
  for (const entry of entries) {
    if (!entry.name.endsWith(".md")) continue;
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const filePath = path.join(dir, entry.name);
    let content: string;
    try {
      content = fs.readFileSync(filePath, "utf-8");
    } catch {
      continue;
    }
    const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(content);
    if (typeof frontmatter.name !== "string" || typeof frontmatter.description !== "string") continue;
    agents.push({
      name: frontmatter.name,
      description: frontmatter.description,
      tools: parseToolList(frontmatter.tools),
      model: typeof frontmatter.model === "string" ? frontmatter.model : undefined,
      systemPrompt: body,
      source,
      filePath,
    });
  }
  return agents;
}

function findProjectAgentsDir(cwd: string): string | null {
  let current = cwd;
  while (true) {
    const candidate = path.join(current, CONFIG_DIR_NAME, "agents");
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate;
    } catch {
      // keep walking up
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function discoverAgents(cwd: string, trusted: boolean): AgentConfig[] {
  const map = new Map<string, AgentConfig>();
  map.set(GENERAL_AGENT.name, GENERAL_AGENT);
  for (const agent of loadAgents(path.join(pluginRoot, "agents"), "builtin")) map.set(agent.name, agent);
  for (const agent of loadAgents(path.join(getAgentDir(), "agents"), "user")) map.set(agent.name, agent);
  if (trusted) {
    const projectDir = findProjectAgentsDir(cwd);
    if (projectDir) {
      for (const agent of loadAgents(projectDir, "project")) map.set(agent.name, agent);
    }
  }
  return Array.from(map.values());
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function clipActivity(text: string, max = 40): string {
  const clean = oneLine(text);
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 3)}...`;
}

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function describeToolCall(part: any): string {
  const name = typeof part?.name === "string" ? part.name : "tool";
  const args = part?.arguments && typeof part.arguments === "object" ? part.arguments : {};
  const raw = args.command ?? args.file_path ?? args.path ?? args.pattern;
  const target = typeof raw === "string" ? oneLine(raw) : "";
  return target ? `→ ${name} ${target}` : `→ ${name}`;
}

const ANSI = {
  reset: "\x1b[0m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
} as const;

function taskIcon(task: Task): string {
  if (task.status === "completed") return `${ANSI.green}✓${ANSI.reset}`;
  if (task.status === "running") return `${ANSI.yellow}○${ANSI.reset}`;
  return `${ANSI.red}✗${ANSI.reset}`;
}

function renderTaskLine(task: Task): string {
  const tokens = `${Math.floor((task.usage.totalTokens || 0) / 1000)}к`;
  const windowSize = `${Math.floor((task.contextWindow || 200_000) / 1000)}к`;
  const elapsed = formatElapsed((task.endedAt ?? Date.now()) - task.startedAt);
  const cost = `$${task.usage.cost.total.toFixed(2)}`;
  const activity = clipActivity(task.lastActivity ?? "");
  return [taskIcon(task), `${tokens}/${windowSize}`, elapsed, cost, activity].filter(Boolean).join(" ");
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const prefix = "\n\n[truncated: ";
  const suffix = ' chars omitted; use subagent action "result" for the full output]';
  let cut = Math.max(0, max - prefix.length - suffix.length - String(text.length).length);
  let omitted = text.length - cut;
  const digits = String(omitted).length;
  cut = Math.max(0, max - prefix.length - suffix.length - digits);
  omitted = text.length - cut;
  if (prefix.length + suffix.length + String(omitted).length >= max) return text.slice(0, max);
  return `${text.slice(0, cut)}${prefix}${omitted}${suffix}`;
}

function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m${s % 60}s`;
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
  const currentScript = process.argv[1];
  const isBunVirtualScript =
    currentScript !== undefined &&
    (currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
  if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
    return { command: process.execPath, args: [currentScript, ...args] };
  }
  const execName = path.basename(process.execPath).toLowerCase();
  if (!/^(node|bun)(\.exe)?$/.test(execName)) {
    return { command: process.execPath, args };
  }
  return { command: "pi", args };
}

function addUsage(total: Usage, raw: any): void {
  if (!raw) return;
  total.input += Number(raw.input) || 0;
  total.output += Number(raw.output) || 0;
  total.cacheRead += Number(raw.cacheRead) || 0;
  total.cacheWrite += Number(raw.cacheWrite) || 0;
  total.totalTokens = Number(raw.totalTokens) || total.totalTokens;
  const cost = raw.cost ?? {};
  total.cost.input += Number(cost.input) || 0;
  total.cost.output += Number(cost.output) || 0;
  total.cost.cacheRead += Number(cost.cacheRead) || 0;
  total.cost.cacheWrite += Number(cost.cacheWrite) || 0;
  total.cost.total += Number(cost.total) || 0;
}

function describeAgentList(agents: AgentConfig[]): string {
  return agents
    .map((agent) => {
      const description = oneLine(agent.description);
      return `${agent.name} — ${description.length > 100 ? description.slice(0, 99) + "…" : description}`;
    })
    .join("; ");
}

function taskSummary(task: Task): string {
  const elapsed = formatDuration((task.endedAt ?? Date.now()) - task.startedAt);
  let line = `${task.id} ${task.agent} [${task.status}] ${elapsed}`;
  if (task.model) line += ` ${task.model}`;
  if (task.turns > 0) line += ` turns=${task.turns}`;
  if (task.status === "running" && task.lastActivity) line += ` — ${task.lastActivity}`;
  if (task.error && task.status !== "completed") line += ` — ${oneLine(task.error).slice(0, 160)}`;
  return line;
}

function taskOutput(task: Task): string {
  if (task.status === "running") {
    return `${task.id} ${task.agent} is still running.${task.lastActivity ? ` Last: ${task.lastActivity}` : ""}`;
  }
  if (task.status === "aborted") return `${task.id} ${task.agent} was stopped.${task.output ? `\n\n${task.output}` : ""}`;
  if (task.status === "failed") {
    const detail = task.error || oneLine(task.stderr).slice(0, 800) || "(no output)";
    const lastOutput = task.output && task.output !== detail ? `\n\nLast output:\n${task.output}` : "";
    return `${task.id} ${task.agent} failed.\n\n${detail}${lastOutput}`;
  }
  return task.output || "(no output)";
}

function resultHeader(task: Task): string {
  return `[background subagent ${task.id} (${task.agent}) ${task.status}]`;
}

function formatResultSection(task: Task, maxBodyChars = MAX_DELIVERED_CHARS): string {
  let body = taskOutput(task);
  if (body.length > maxBodyChars) body = truncate(body, maxBodyChars);
  return `${resultHeader(task)}\n${body}`;
}

function buildDeliveryContent(pending: Task[]): string {
  const separator = "\n\n---\n\n";
  const full = pending.map((task) => formatResultSection(task)).join(separator);
  if (full.length <= MAX_DELIVERED_BATCH_CHARS) return full;

  const headersLength = pending.reduce((sum, task) => sum + resultHeader(task).length + 1, 0);
  const separatorsLength = separator.length * Math.max(0, pending.length - 1);
  const perTaskBudget = Math.floor(
    (MAX_DELIVERED_BATCH_CHARS - headersLength - separatorsLength) / pending.length,
  );
  const sectionBudget = Math.max(64, Math.min(MAX_DELIVERED_CHARS, perTaskBudget));
  const balanced = pending
    .map((task) => formatResultSection(task, sectionBudget))
    .join(separator);
  return balanced.length <= MAX_DELIVERED_BATCH_CHARS
    ? balanced
    : truncate(balanced, MAX_DELIVERED_BATCH_CHARS);
}

function buildDeliveryDetails(pending: Task[]) {
  const taskDetails = pending.map((task) => ({ id: task.id, agent: task.agent, status: task.status }));
  if (taskDetails.length === 1) {
    return { tasks: taskDetails, ...taskDetails[0] };
  }
  return { tasks: taskDetails };
}

function deliverResults(pi: ExtensionAPI, pending: Task[]): boolean {
  if (pending.length === 0) return false;
  const content = buildDeliveryContent(pending);
  try {
    // Pi's sendMessage returns void; synchronous failures throw, while async failures are
    // reported through the extension error channel. A successful call queues a follow-up run.
    pi.sendMessage(
      {
        customType: "subagent-result",
        content,
        display: true,
        // Always an object with a tasks array; single-task legacy fields remain for consumers.
        details: buildDeliveryDetails(pending),
      },
      { deliverAs: "followUp", triggerTurn: true },
    );
    return true;
  } catch {
    // Session may be closing or the extension context may be stale.
    return false;
  }
}

export interface SubagentsPluginDeps {
  spawn?: typeof spawn;
  mkdtempSync?: typeof fs.mkdtempSync;
  writeFileSync?: typeof fs.writeFileSync;
  rmSync?: typeof fs.rmSync;
  herdrStatusOptions?: Partial<HerdrStatusOptions>;
  followUpStartTimeoutMs?: number;
}

export default function subagentsPlugin(pi: ExtensionAPI, deps: SubagentsPluginDeps = {}) {
  const depth = Number(process.env[DEPTH_ENV] ?? 0) || 0;
  if (depth >= MAX_DEPTH) return;

  const spawnProcess = deps.spawn ?? spawn;
  const mkdtempSync = deps.mkdtempSync ?? fs.mkdtempSync;
  const writeFileSync = deps.writeFileSync ?? fs.writeFileSync;
  const rmSync = deps.rmSync ?? fs.rmSync;

  const tasks = new Map<string, Task>();
  let nextId = 1;
  let sessionGeneration = 0;
  let shuttingDown = false;
  let registered = false;
  let mainActive = false;
  const awaitingFollowUpTaskIds = new Set<string>();
  let awaitingFollowUpTimer: ReturnType<typeof setTimeout> | undefined;
  let notificationRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let flushScheduledForGeneration: number | undefined;
  let latestContext: ExtensionContext | undefined;
  const followUpStartTimeoutMs =
    deps.followUpStartTimeoutMs ?? DEFAULT_FOLLOW_UP_START_TIMEOUT_MS;
  const herdrStatus = new HerdrStatusController({
    ...deps.herdrStatusOptions,
    hasRunningTasks: () => hasRunningTasksForGeneration(tasks.values(), sessionGeneration),
    // Nested subagent processes must not overwrite the main agent's herdr status.
    enabled: () => depth === 0 && isHerdrStatusEnabled(),
  });
  registerHerdrStatusEvents(pi as unknown as HerdrWiringApi, herdrStatus);

  function killProcess(task: Task): void {
    const proc = task.proc;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    proc.kill("SIGTERM");
    task.killTimer = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
    }, 5000);
    task.killTimer.unref?.();
  }

  function stopTask(task: Task, notify: boolean): void {
    task.notify = notify;
    task.stopRequested = true;
    if (task.status === "running") killProcess(task);
  }

  function isMainBusy(): boolean {
    if (mainActive) return true;
    const ctx = latestContext;
    if (ctx && typeof ctx.isIdle === "function") {
      try {
        return !ctx.isIdle();
      } catch {
        // Fall back to tracked lifecycle state if the context is stale.
      }
    }
    return false;
  }

  function hasPendingNotifications(): boolean {
    for (const task of tasks.values()) {
      if (
        task.generation === sessionGeneration &&
        task.background &&
        task.notify &&
        task.status !== "running" &&
        task.notificationPending &&
        !task.notificationDelivered &&
        !task.resultRead
      ) {
        return true;
      }
    }
    return false;
  }

  function isAwaitingFollowUpStart(): boolean {
    return awaitingFollowUpTaskIds.size > 0;
  }

  function followUpStillExpected(): boolean {
    return isAwaitingFollowUpStart() || hasPendingNotifications();
  }

  function clearAwaitingFollowUpTimer(): void {
    if (awaitingFollowUpTimer) {
      clearTimeout(awaitingFollowUpTimer);
      awaitingFollowUpTimer = undefined;
    }
  }

  function resetAwaitingFollowUpStart(): void {
    awaitingFollowUpTaskIds.clear();
    clearAwaitingFollowUpTimer();
  }

  function confirmAwaitingFollowUpStart(): void {
    for (const id of awaitingFollowUpTaskIds) {
      const task = tasks.get(id);
      if (!task || task.generation !== sessionGeneration) continue;
      task.notificationPending = false;
      task.notificationDelivered = true;
    }
    resetAwaitingFollowUpStart();
  }

  function revertAwaitingFollowUpToPending(): void {
    const ids = Array.from(awaitingFollowUpTaskIds);
    resetAwaitingFollowUpStart();
    for (const id of ids) {
      const task = tasks.get(id);
      if (!task || task.generation !== sessionGeneration) continue;
      if (task.resultRead) {
        task.notificationPending = false;
        continue;
      }
      if (task.notificationDelivered) continue;
      task.notificationPending = true;
    }
  }

  function clearNotificationRetry(): void {
    if (notificationRetryTimer) {
      clearTimeout(notificationRetryTimer);
      notificationRetryTimer = undefined;
    }
  }

  function scheduleAwaitingFollowUpStartTimeout(): void {
    if (awaitingFollowUpTimer) clearTimeout(awaitingFollowUpTimer);
    const generation = sessionGeneration;
    awaitingFollowUpTimer = setTimeout(() => {
      awaitingFollowUpTimer = undefined;
      if (shuttingDown || generation !== sessionGeneration || !isAwaitingFollowUpStart()) return;
      if (isMainBusy()) {
        // A run or compaction is still starting. Keep the sent notifications awaiting
        // confirmation so they are not re-sent; re-arm in case the session goes idle
        // without ever emitting agent_start.
        herdrStatus.onTasksChanged({ followUpRequested: followUpStillExpected() });
        scheduleAwaitingFollowUpStartTimeout();
        return;
      }
      revertAwaitingFollowUpToPending();
      if (hasPendingNotifications()) {
        flushPendingNotifications();
      } else {
        herdrStatus.onTasksChanged({ followUpRequested: false });
      }
    }, followUpStartTimeoutMs);
    awaitingFollowUpTimer.unref?.();
  }

  function scheduleNotificationRetry(): void {
    if (shuttingDown || notificationRetryTimer) return;
    const generation = sessionGeneration;
    notificationRetryTimer = setTimeout(() => {
      notificationRetryTimer = undefined;
      if (shuttingDown || generation !== sessionGeneration) return;
      if (isAwaitingFollowUpStart() || !hasPendingNotifications()) return;
      if (mainActive) return;
      if (isMainBusy()) {
        scheduleNotificationRetry();
        return;
      }
      flushPendingNotifications();
    }, followUpStartTimeoutMs);
    notificationRetryTimer.unref?.();
  }

  function flushPendingNotifications(): boolean {
    if (shuttingDown || isMainBusy() || isAwaitingFollowUpStart()) return false;
    const pending = Array.from(tasks.values()).filter(
      (task) =>
        task.generation === sessionGeneration &&
        task.background &&
        task.notify &&
        task.status !== "running" &&
        task.notificationPending &&
        !task.notificationDelivered &&
        !task.resultRead,
    );
    if (pending.length === 0) return false;
    const sent = deliverResults(pi, pending);
    if (sent) {
      clearNotificationRetry();
      // Pi's sendMessage is fire-and-forget. Keep notifications pending until the
      // follow-up run actually starts; if it never starts, timeout reverts and retries.
      for (const task of pending) awaitingFollowUpTaskIds.add(task.id);
      scheduleAwaitingFollowUpStartTimeout();
      pruneTasks();
      herdrStatus.onTasksChanged({ followUpRequested: true });
    } else {
      // Keep notifications pending for a later safe flush.
      scheduleNotificationRetry();
      herdrStatus.onTasksChanged({ followUpRequested: followUpStillExpected() });
    }
    return sent;
  }

  function scheduleNotificationFlush(): void {
    if (shuttingDown) return;
    if (flushScheduledForGeneration === sessionGeneration) return;
    const generation = sessionGeneration;
    flushScheduledForGeneration = generation;
    queueMicrotask(() => {
      if (flushScheduledForGeneration === generation) flushScheduledForGeneration = undefined;
      if (shuttingDown || generation !== sessionGeneration) return;
      if (isMainBusy()) {
        // A run or compaction can claim the session before this microtask runs.
        // An active main run will flush on agent_settled; otherwise retry until idle.
        if (!mainActive) scheduleNotificationRetry();
        return;
      }
      if (isAwaitingFollowUpStart()) return;
      flushPendingNotifications();
    });
  }

  let activeCtx: ExtensionContext | undefined;
  let widgetTimer: ReturnType<typeof setInterval> | undefined;
  const WIDGET_KEY = "subagent-status";

  function isFinishedVisible(task: Task, now: number): boolean {
    return task.status !== "running" && task.endedAt !== undefined && now - task.endedAt < FINISHED_VISIBLE_MS;
  }

  function hasVisibleTasks(): boolean {
    const now = Date.now();
    return Array.from(tasks.values()).some(
      (task) =>
        task.generation === sessionGeneration &&
        (task.status === "running" || isFinishedVisible(task, now)),
    );
  }

  function updateWidget(): void {
    if (shuttingDown || !activeCtx?.hasUI) return;
    const now = Date.now();
    const all = Array.from(tasks.values()).filter((task) => task.generation === sessionGeneration);
    if (all.length === 0) {
      activeCtx.ui.setWidget(WIDGET_KEY, undefined);
      return;
    }
    const running = all.filter((task) => task.status === "running");
    const finished = all
      .filter((task) => isFinishedVisible(task, now))
      .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
    const visibleTasks = [...running, ...finished]
      .slice(0, 5)
      .sort((a, b) => a.startedAt - b.startedAt);
    if (visibleTasks.length === 0) {
      activeCtx.ui.setWidget(WIDGET_KEY, undefined);
      return;
    }
    activeCtx.ui.setWidget(WIDGET_KEY, visibleTasks.map(renderTaskLine), { placement: "belowEditor" });
  }

  function stopWidgetTimerIfIdle(): void {
    if (!widgetTimer) return;
    if (hasVisibleTasks()) return;
    clearInterval(widgetTimer);
    widgetTimer = undefined;
  }

  function ensureWidgetTimer(): void {
    if (widgetTimer || shuttingDown || !activeCtx?.hasUI) return;
    if (!hasVisibleTasks()) return;
    widgetTimer = setInterval(() => {
      updateWidget();
      stopWidgetTimerIfIdle();
    }, 1000);
    widgetTimer.unref?.();
  }

  function scheduleFinishedExpiry(task: Task): void {
    if (shuttingDown || task.generation !== sessionGeneration) return;
    if (task.expiryTimer) clearTimeout(task.expiryTimer);
    task.expiryTimer = setTimeout(() => {
      task.expiryTimer = undefined;
      if (shuttingDown || task.generation !== sessionGeneration) return;
      updateWidget();
      stopWidgetTimerIfIdle();
    }, FINISHED_VISIBLE_MS);
    task.expiryTimer.unref?.();
  }

  function startTask(
    task: Task,
    agent: AgentConfig,
    defaults: {
      model?: string;
      thinkingLevel?: string;
      trusted: boolean;
      cwd: string;
      contextWindow: number;
    },
    parentSignal?: AbortSignal,
  ): Promise<void> {
    return new Promise((resolve) => {
      let settled = false;
      const args: string[] = ["--mode", "json", "-p", "--no-session"];
      const inheritsModel = !agent.model;
      const model = agent.model ?? defaults.model;
      if (model) args.push("--model", model);
      if (inheritsModel && defaults.thinkingLevel) args.push("--thinking", defaults.thinkingLevel);
      if (agent.tools && agent.tools.length > 0) args.push("--tools", agent.tools.join(","));
      args.push(defaults.trusted ? "--approve" : "--no-approve");

      let tmpDir: string | undefined;

      const cleanup = () => {
        if (task.killTimer) clearTimeout(task.killTimer);
        if (tmpDir) {
          try {
            rmSync(tmpDir, { recursive: true, force: true });
          } catch {
            // ignore
          }
        }
      };
      task.cleanup = cleanup;

      const finish = (
        code: number | null,
        signal: NodeJS.Signals | null,
        spawnError?: Error,
        prepError?: string,
      ) => {
        if (settled) return;
        settled = true;
        cleanup();
        task.endedAt = Date.now();
        if (prepError !== undefined) {
          task.status = "failed";
          task.error = prepError;
        } else if (task.stopRequested) {
          task.status = "aborted";
        } else if (spawnError) {
          task.status = "failed";
          task.error = `Failed to spawn subagent: ${spawnError.message}`;
        } else if (signal) {
          task.status = "failed";
          task.error ||= `Subagent terminated by signal ${signal}`;
        } else if (code !== 0) {
          task.status = "failed";
          task.error ||= `Subagent exited with code ${code}`;
        } else if (task.stopReason === "aborted") {
          task.status = "aborted";
        } else if (task.stopReason === "error") {
          task.status = "failed";
        } else {
          task.status = "completed";
        }

        // Stale tasks from a previous session still clean up and close their process, but must
        // not report status, usage, or deliver results into the new session.
        if (task.generation === sessionGeneration && !shuttingDown) {
          scheduleFinishedExpiry(task);
          updateWidget();
          ensureWidgetTimer();
          stopWidgetTimerIfIdle();

          if (task.provider && task.model) {
            try {
              pi.appendUsage({
                kind: "subagent",
                provider: task.provider,
                model: task.model,
                usage: task.usage,
                note: task.agent,
              });
            } catch {
              // Usage accounting is best-effort.
            }
          }

          if (task.background && task.notify) {
            task.notificationPending = true;
            if (!isMainBusy() && !isAwaitingFollowUpStart()) {
              scheduleNotificationFlush();
            } else if (!mainActive && isMainBusy()) {
              // Session is busy before agent_start (e.g. compaction); retry if no event follows.
              scheduleNotificationRetry();
            }
            // If the main run is active or another follow-up was just queued, keep this
            // notification pending until a safe idle point (the next agent_settled).
            herdrStatus.onTasksChanged({ followUpRequested: followUpStillExpected() });
          } else {
            herdrStatus.onTasksChanged({ followUpRequested: followUpStillExpected() });
          }
        }
        resolve();
      };

      try {
        if (agent.systemPrompt.trim()) {
          tmpDir = mkdtempSync(path.join(os.tmpdir(), "pi-subagent-"));
          const promptPath = path.join(tmpDir, "prompt.md");
          writeFileSync(promptPath, agent.systemPrompt, { encoding: "utf-8", mode: 0o600 });
          args.push("--append-system-prompt", promptPath);
        }
      } catch (error) {
        finish(
          null,
          null,
          undefined,
          `Failed to prepare subagent prompt: ${error instanceof Error ? error.message : String(error)}`,
        );
        return;
      }

      args.push(`Task: ${task.task}`);

      it: {
        let proc: ChildProcess;
        try {
          const invocation = getPiInvocation(args);
          proc = spawnProcess(invocation.command, invocation.args, {
            cwd: defaults.cwd,
            shell: false,
            stdio: ["ignore", "pipe", "pipe"],
            env: { ...process.env, [DEPTH_ENV]: String(depth + 1) },
          });
        } catch (error) {
          finish(null, null, error instanceof Error ? error : new Error(String(error)));
          break it;
        }

        task.proc = proc;
        let buffer = "";
        let exited = false;

        const processLine = (line: string) => {
          if (!line.trim()) return;
          let event: any;
          try {
            event = JSON.parse(line);
          } catch {
            return;
          }
          if (event?.type !== "message_end") return;
          const message = event.message;
          if (!message || message.role !== "assistant") return;

          task.turns++;
          if (typeof message.provider === "string") task.provider = message.provider;
          if (typeof message.model === "string") task.model = message.model;
          if (typeof message.stopReason === "string") task.stopReason = message.stopReason;
          if (typeof message.errorMessage === "string" && message.errorMessage.trim()) {
            task.error = message.errorMessage;
          }
          addUsage(task.usage, message.usage);

          if (Array.isArray(message.content)) {
            let text = "";
            let activity: string | undefined;
            for (const part of message.content) {
              if (part?.type === "text" && typeof part.text === "string") {
                text += part.text;
                if (part.text.trim()) activity = oneLine(part.text);
              } else if (part?.type === "toolCall") {
                activity = describeToolCall(part);
              }
            }
            if (text.trim()) {
              task.output = text.length > MAX_STORED_CHARS ? text.slice(0, MAX_STORED_CHARS) : text;
            }
            if (activity) task.lastActivity = clipActivity(activity);
          }
          updateWidget();
        };

        proc.stdout?.on("data", (data) => {
          const lines = data.toString().split("\n");
          lines[0] = buffer + lines[0];
          buffer = lines.pop() || "";
          for (const line of lines) processLine(line);
        });
        proc.stderr?.on("data", (data) => {
          task.stderr += data.toString();
          if (task.stderr.length > 20_000) task.stderr = task.stderr.slice(-20_000);
        });
        proc.on("exit", () => {
          exited = true;
        });
        proc.on("close", (code, terminationSignal) => {
          if (buffer.trim()) processLine(buffer);
          finish(code, terminationSignal);
        });
        proc.on("error", (error) => {
          if (!exited) finish(null, null, error);
        });

        if (parentSignal) {
          if (parentSignal.aborted) stopTask(task, false);
          else parentSignal.addEventListener("abort", () => stopTask(task, false), { once: true });
        }
      }
    });
  }

  function pruneTasks(): void {
    if (tasks.size <= MAX_TASKS) return;
    const removeTask = (id: string, task: Task) => {
      if (task.expiryTimer) {
        clearTimeout(task.expiryTimer);
        task.expiryTimer = undefined;
      }
      tasks.delete(id);
    };
    // Prune oldest finished non-pending tasks first.
    for (const [id, task] of tasks) {
      if (tasks.size <= MAX_TASKS) break;
      if (task.status === "running") continue;
      if (task.notificationPending) continue;
      removeTask(id, task);
    }
    // Hard cap: if pending notifications alone exceed MAX_TASKS, drop oldest pending tasks.
    for (const [id, task] of tasks) {
      if (tasks.size <= MAX_TASKS) break;
      if (task.status === "running") continue;
      removeTask(id, task);
    }
    // Defensive final cap: task creation is bounded by MAX_RUNNING, but never exceed MAX_TASKS.
    for (const [id, task] of tasks) {
      if (tasks.size <= MAX_TASKS) break;
      removeTask(id, task);
    }
  }

  function registerTool(ctx: ExtensionContext): void {
    const agents = discoverAgents(ctx.cwd, ctx.isProjectTrusted());
    const agentList = describeAgentList(agents);

    pi.registerTool({
      name: "subagent",
      label: "Subagent",
      description: [
        "Delegate work to a subagent with its own isolated context window.",
        'action "run" starts a task in the background by default and its result is delivered automatically when it finishes; background runs never block and must not be waited or polled for.',
        'Use "status" to list/show tasks, "result" to read a task output, "stop" to cancel a running task.',
        'Set background:false only when the task explicitly requires waiting for the result in the same turn.',
        `Available agents: ${agentList}.`,
      ].join(" "),
      promptSnippet: "Delegate self-contained work to a background subagent with its own context; never wait or poll for it",
      promptGuidelines: [
        "Use subagent with action run for self-contained exploration, research, or implementation that should stay out of the main context. After starting a subagent in the background, do not wait for it or block the current turn: either continue with other useful work, or end your turn with a brief status/answer for the user (including the agent's id and name). NEVER poll or wait in a loop for a still-running background task: do not call status/result repeatedly while it runs, and do not use sleep, polling, or shell waits to block until it finishes. Its result is delivered automatically as a follow-up notification when it finishes; do not request result for the running task on your own initiative, read it after the completion notification arrives (or once status shows the task is already completed). A single status call (e.g. listing tasks or checking one id) or a single result call in direct response to an explicit user request or for an unknown task id is allowed. Use background:false only when the task explicitly requires waiting for the result in the same turn.",
        "Never announce that you are starting a subagent (or say \"I'll launch/run/delegate...\") unless you actually emit the subagent tool call in the same assistant message; a promise without a tool call ends the turn and the subagent is never started — if you say it, call the tool now.",
      ],
      parameters: Type.Object({
        action: Type.Optional(
          Type.Union([Type.Literal("run"), Type.Literal("status"), Type.Literal("result"), Type.Literal("stop")], {
            description: 'Action to perform. Default: "run".',
          }),
        ),
        agent: Type.Optional(
          Type.String({ description: 'Agent name for action "run". Default: "general".' }),
        ),
        task: Type.Optional(Type.String({ description: 'Task description for action "run".' })),
        id: Type.Optional(Type.String({ description: 'Task id for "status", "result", or "stop".' })),
        background: Type.Optional(
          Type.Boolean({ description: 'For "run": run in background (default true). Set false only when the task explicitly requires waiting for the result in the same turn.' }),
        ),
      }),

      async execute(_toolCallId, params, signal, _onUpdate, toolCtx) {
        if (toolCtx) latestContext = toolCtx;
        const action = params.action ?? "run";

        if (action === "status") {
          if (params.id) {
            const task = tasks.get(params.id);
            if (!task) {
              return { content: [{ type: "text", text: `Unknown task id: ${params.id}` }], details: {} };
            }
            return { content: [{ type: "text", text: taskSummary(task) }], details: {} };
          }
          if (tasks.size === 0) {
            return { content: [{ type: "text", text: "No subagent tasks." }], details: {} };
          }
          const list = Array.from(tasks.values())
            .slice(-20)
            .map(taskSummary)
            .join("\n");
          return { content: [{ type: "text", text: list }], details: {} };
        }

        if (action === "result") {
          if (!params.id) {
            return { content: [{ type: "text", text: 'Missing "id" for action "result".' }], details: {} };
          }
          const task = tasks.get(params.id);
          if (!task) {
            return { content: [{ type: "text", text: `Unknown task id: ${params.id}` }], details: {} };
          }
          if (task.status !== "running") {
            task.resultRead = true;
            task.notificationPending = false;
            pruneTasks();
            if (task.generation === sessionGeneration && !shuttingDown) {
              herdrStatus.onTasksChanged({ followUpRequested: followUpStillExpected() });
            }
          }
          return {
            content: [{ type: "text", text: truncate(taskOutput(task), MAX_RESULT_CHARS) }],
            details: {},
          };
        }

        if (action === "stop") {
          if (!params.id) {
            return { content: [{ type: "text", text: 'Missing "id" for action "stop".' }], details: {} };
          }
          const task = tasks.get(params.id);
          if (!task) {
            return { content: [{ type: "text", text: `Unknown task id: ${params.id}` }], details: {} };
          }
          if (task.status === "running") {
            stopTask(task, false);
            return { content: [{ type: "text", text: `Stopping ${task.id} (${task.agent}).` }], details: {} };
          }
          return { content: [{ type: "text", text: `Task ${task.id} is already ${task.status}.` }], details: {} };
        }

        const taskText = params.task?.trim();
        if (!taskText) {
          return { content: [{ type: "text", text: 'Missing "task" for action "run".' }], details: {} };
        }

        const running = countRunningTasksForGeneration(tasks.values(), sessionGeneration);
        if (running >= MAX_RUNNING) {
          return {
            content: [{ type: "text", text: `Too many running subagents (${running}). Wait for one to finish or stop one.` }],
            details: {},
          };
        }

        const available = discoverAgents(toolCtx.cwd, toolCtx.isProjectTrusted());
        const agentName = params.agent?.trim() || "general";
        const agent = available.find((candidate) => candidate.name === agentName);
        if (!agent) {
          return {
            content: [
              {
                type: "text",
                text: `Unknown agent: "${agentName}". Available: ${available.map((a) => a.name).join(", ")}.`,
              },
            ],
            details: {},
          };
        }

        const id = `sa-${nextId++}`;
        const background = params.background !== false;

        const modelRef = agent.model ?? (toolCtx.model ? `${toolCtx.model.provider}/${toolCtx.model.id}` : undefined);
        let modelProvider: string | undefined;
        let modelId: string | undefined;
        if (modelRef) {
          const slash = modelRef.indexOf("/");
          if (slash > 0) {
            modelProvider = modelRef.slice(0, slash);
            modelId = modelRef.slice(slash + 1);
          } else {
            modelProvider = toolCtx.model?.provider;
            modelId = modelRef;
          }
        }
        let contextWindow =
          (modelProvider && modelId ? toolCtx.modelRegistry?.find(modelProvider, modelId)?.contextWindow : undefined) ??
          toolCtx.model?.contextWindow ??
          200_000;

        const task: Task = {
          id,
          generation: sessionGeneration,
          agent: agent.name,
          task: taskText,
          status: "running",
          background,
          notify: background,
          startedAt: Date.now(),
          output: "",
          stderr: "",
          lastActivity: clipActivity(taskText),
          turns: 0,
          model: modelId,
          provider: modelProvider,
          contextWindow,
          usage: zeroUsage(),
        };
        tasks.set(id, task);
        pruneTasks();
        updateWidget();
        ensureWidgetTimer();
        herdrStatus.onTasksChanged();

        const defaults = {
          model: toolCtx.model ? `${toolCtx.model.provider}/${toolCtx.model.id}` : undefined,
          thinkingLevel: toolCtx.thinkingLevel,
          trusted: toolCtx.isProjectTrusted(),
          cwd: toolCtx.cwd,
          contextWindow,
        };

        if (background) {
          void startTask(task, agent, defaults);
          return {
            content: [
              {
                type: "text",
                text: `Started background subagent ${id} (${agent.name}). Its result will be delivered automatically as a follow-up notification when it finishes. Do not wait for it or block the current turn: either continue with other useful work, or end your turn with a brief status/answer for the user (including the agent's id and name). Do not poll or wait in a loop for the still-running task (no repeated status/result calls, sleep, polling, or shell waits), and do not request result for the running task on your own initiative; read its result after the completion notification arrives (or once status shows the task is already completed). A single status call (e.g. listing tasks or checking one id) or a single result call in direct response to an explicit user request or for an unknown task id is allowed.`,
              },
            ],
            details: { id, agent: agent.name },
          };
        }

        await startTask(task, agent, defaults, signal);
        return {
          content: [{ type: "text", text: truncate(taskOutput(task), MAX_RESULT_CHARS) }],
          details: { id, agent: agent.name, status: task.status },
        };
      },
    });
  }

  pi.on("before_agent_start", async (_event, ctx) => {
    if (ctx) latestContext = ctx;
    confirmAwaitingFollowUpStart();
  });

  pi.on("agent_start", async (_event, ctx) => {
    if (ctx) latestContext = ctx;
    mainActive = true;
    confirmAwaitingFollowUpStart();
  });

  pi.on("agent_settled", async (_event, ctx) => {
    if (ctx) latestContext = ctx;
    mainActive = false;
    flushPendingNotifications();
  });

  pi.on("session_start", async (_event, ctx) => {
    sessionGeneration++;
    shuttingDown = false;
    mainActive = false;
    resetAwaitingFollowUpStart();
    clearNotificationRetry();
    flushScheduledForGeneration = undefined;
    latestContext = ctx;
    // Kill any children left over from a previous session and start with a fresh task list.
    for (const task of tasks.values()) {
      if (task.expiryTimer) {
        clearTimeout(task.expiryTimer);
        task.expiryTimer = undefined;
      }
      if (task.status === "running") stopTask(task, false);
    }
    tasks.clear();
    if (widgetTimer) {
      clearInterval(widgetTimer);
      widgetTimer = undefined;
    }
    activeCtx = ctx;
    if (!registered) {
      registered = true;
      registerTool(ctx);
    }
    updateWidget();
    ensureWidgetTimer();
  });

  pi.on("session_shutdown", async () => {
    sessionGeneration++;
    shuttingDown = true;
    mainActive = false;
    resetAwaitingFollowUpStart();
    clearNotificationRetry();
    flushScheduledForGeneration = undefined;
    latestContext = undefined;
    if (widgetTimer) {
      clearInterval(widgetTimer);
      widgetTimer = undefined;
    }
    if (activeCtx?.hasUI) activeCtx.ui.setWidget(WIDGET_KEY, undefined);
    activeCtx = undefined;
    for (const task of tasks.values()) {
      if (task.expiryTimer) {
        clearTimeout(task.expiryTimer);
        task.expiryTimer = undefined;
      }
      if (task.status === "running") stopTask(task, false);
    }
  });
}
