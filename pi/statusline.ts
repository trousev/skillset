import { execFileSync } from "node:child_process";
import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import {
  ANSI_STRIKETHROUGH,
  computePrColor,
  extractPrRefs,
  hyperlink,
  PR_COLOR_ANSI,
  PR_POLL_INTERVAL_MS,
  recordMentionedRefs,
  renderPrWidget,
  selectDuePrRefs,
  type PrColor,
  type PrRef,
  type PrStatusData,
} from "./pr-status.ts";

const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";
const RST = "\x1b[0m";
const COLORS = {
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  cyan: "\x1b[36m",
  purple: PR_COLOR_ANSI.purple,
  lightGreen: PR_COLOR_ANSI.lightGreen,
  darkGreen: PR_COLOR_ANSI.darkGreen,
} as const;

// DeepSeek prices, USD per 1M tokens (api-docs.deepseek.com/quick_start/pricing).
// Off-peak = half of these; peak is 01:00-04:00 and 06:00-10:00 UTC, Mon-Fri.
const DEEPSEEK_RATES = {
  pro: { miss: 1.32, hit: 0.044, out: 3.96 },
  flash: { miss: 0.3, hit: 0.006, out: 1.2 },
} as const;
const PEAK_HOURS_UTC = [
  [1, 4],
  [6, 10],
] as const;

interface GitInfo {
  repo: string;
  name: string;
  branch: string;
  dirty: boolean;
  repoSlug: string;
}

interface PrInfo {
  n: number;
  url: string;
  color: PrColor;
}

interface CacheEntry<T> {
  at: number;
  value: T;
}

function envInt(name: string): number | null {
  const value = parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function runText(command: string, args: string[], cwd: string): string {
  try {
    return execFileSync(command, args, {
      cwd,
      encoding: "utf-8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

function githubSlug(remote: string): string {
  const index = remote.indexOf("github.com");
  if (index < 0) return "";
  return remote
    .slice(index + "github.com".length)
    .replace(/^[:/]+/, "")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
}

function getGitInfo(cwd: string, force = false): GitInfo | null {
  const cached = gitCache.get(cwd);
  if (!force && cached && Date.now() - cached.at < 30_000) return cached.value;

  let info: GitInfo | null = null;
  const toplevel = runText("git", ["rev-parse", "--show-toplevel"], cwd);
  if (toplevel) {
    const remote = runText("git", ["remote", "get-url", "origin"], cwd);
    const name = remote ? basename(remote.replace(/\.git$/, "")) : basename(toplevel);
    const repo =
      name
        .split(/[-_.\s]+/)
        .filter(Boolean)
        .map((word) => word[0])
        .join("") || "?";
    let branch = runText("git", ["rev-parse", "--abbrev-ref", "HEAD"], cwd);
    if (branch === "HEAD") branch = runText("git", ["rev-parse", "--short", "HEAD"], cwd);
    const dirty = runText("git", ["status", "--porcelain"], cwd).length > 0;
    info = { repo, name, branch, dirty, repoSlug: githubSlug(remote) };
  }
  gitCache.set(cwd, { at: Date.now(), value: info });
  return info;
}

function modelAlias(model: string): string {
  const lower = model.toLowerCase();
  for (const family of ["opus", "sonnet", "haiku", "fable", "deepseek"]) {
    if (lower.includes(family)) return family;
  }
  return lower.split("-")[0].slice(0, 8);
}

function sizeLabel(window: number): string {
  if (window >= 1_000_000) return `${Math.floor(window / 1_000_000)}m`;
  return `${Math.floor(window / 1_000)}k`;
}

function ratesFor(model: string | undefined) {
  const lower = (model ?? "").toLowerCase();
  if (!lower.includes("deepseek")) return null;
  return DEEPSEEK_RATES[lower.includes("pro") ? "pro" : "flash"];
}

function peakEdges(date: Date): { end: Date | null; start: Date | null } {
  for (let i = 0; i < 8; i++) {
    const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + i));
    const weekday = day.getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    for (const [from, to] of PEAK_HOURS_UTC) {
      const start = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), from));
      const end = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), to));
      if (end <= date) continue;
      return start <= date ? { end, start: null } : { end: null, start };
    }
  }
  return { end: null, start: null };
}

function atPeak(timestamp: string | number | undefined): boolean {
  if (timestamp === undefined) return false;
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return false;
  return peakEdges(date).end !== null;
}

function formatHm(seconds: number): string {
  const totalMinutes = Math.floor(Math.max(0, seconds) / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours}:${String(minutes).padStart(2, "0")}`;
}

function formatElapsed(seconds: number): string {
  const total = Math.floor(Math.max(0, seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  return `${minutes}:${String(secs).padStart(2, "0")}`;
}

function costColor(value: number): string {
  if (value < 0.1) return DIM;
  if (value < 0.5) return COLORS.green;
  if (value < 1) return COLORS.yellow;
  return COLORS.red;
}

interface SessionStats {
  spend: number | null;
  cacheHits: number;
  promptTokens: number;
}

function sessionStats(ctx: ExtensionContext): SessionStats {
  let total = 0;
  let hasUsage = false;
  let cacheHits = 0;
  let promptTokens = 0;
  const fallbackModel = ctx.model?.id;
  for (const entry of ctx.sessionManager.getEntries()) {
    let usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } } | undefined;
    let model = fallbackModel;
    let timestamp: string | undefined;

    if (entry.type === "message" && entry.message.role === "assistant") {
      usage = entry.message.usage;
      model = (entry.message as { model?: string }).model ?? fallbackModel;
      timestamp = entry.timestamp;
    } else if (entry.type === "usage") {
      usage = entry.usage;
      model = entry.model ?? fallbackModel;
      timestamp = entry.timestamp;
    } else if ((entry.type === "compaction" || entry.type === "branch_summary") && entry.usage) {
      usage = entry.usage;
      timestamp = entry.timestamp;
    } else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage) {
      usage = entry.message.usage;
      timestamp = entry.timestamp;
    } else {
      continue;
    }
    if (!usage) continue;
    hasUsage = true;
    const miss = (usage.input ?? 0) + (usage.cacheWrite ?? 0);
    const hit = usage.cacheRead ?? 0;
    cacheHits += hit;
    promptTokens += miss + hit;

    const rates = ratesFor(model);
    if (rates) {
      const out = usage.output ?? 0;
      const multiplier = atPeak(timestamp) ? 2 : 1;
      total += ((miss * rates.miss + hit * rates.hit + out * rates.out) * multiplier) / 1e6;
    } else {
      total += usage.cost?.total ?? 0;
    }
  }
  return {
    spend: hasUsage && total > 0 ? total : null,
    cacheHits,
    promptTokens,
  };
}

export interface StatuslineController {
  enable(ctx: ExtensionContext): void;
  disable(ctx?: ExtensionContext): void;
  stop(): void;
  refresh(ctx: ExtensionContext): void;
  observe(value: unknown): void;
  agentStart(): void;
  agentSettled(): void;
}

const PR_JSON_FIELDS =
  "number,url,state,isDraft,mergeable,reviewDecision,mergeStateStatus,statusCheckRollup,reviews";
const gitCache = new Map<string, CacheEntry<GitInfo | null>>();
const prCache = new Map<string, CacheEntry<PrInfo | null>>();
const prInFlight = new Set<string>();

export function createStatusline(pi: ExtensionAPI): StatuslineController {
  let active = false;
  let activeCtx: ExtensionContext | undefined;
  let tui: { requestRender(): void } | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let runStartedAt: number | null = null;
  let runElapsedMs: number | null = null;

  const mentioned = new Map<string, PrRef>();
  const mentionedStatus = new Map<string, CacheEntry<PrInfo | null>>();
  const mentionedInFlight = new Set<string>();
  let pollingMentioned = false;
  let mentionPollAgain = false;
  let lifecycleGeneration = 0;
  let pollRunId = 0;

  async function fetchPrData(repoSlug: string, selector: string, cwd: string): Promise<PrStatusData | null> {
    try {
      const result = await pi.exec(
        "gh",
        ["pr", "view", selector, "--json", PR_JSON_FIELDS, "-R", repoSlug],
        { cwd, timeout: 15_000 },
      );
      if (result.code !== 0 || !result.stdout.trim()) return null;
      return JSON.parse(result.stdout) as PrStatusData;
    } catch {
      return null;
    }
  }

  function collectMentions(value: unknown): boolean {
    const result = recordMentionedRefs(mentioned, extractPrRefs(value));
    for (const key of result.evicted) {
      mentionedStatus.delete(key);
      mentionedInFlight.delete(key);
    }
    return result.added > 0 || result.evicted.length > 0;
  }

  function scanSessionMentions(ctx: ExtensionContext): boolean {
    let added = false;
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type === "message") {
        added = collectMentions(entry.message) || added;
      } else if (entry.type === "custom_message") {
        added = collectMentions(entry.content) || added;
      } else if (entry.type === "compaction" || entry.type === "branch_summary") {
        added = collectMentions(entry.summary) || added;
      } else if (entry.type === "context_edit" && entry.replacement) {
        added = collectMentions(entry.replacement.content) || added;
      }
    }
    return added;
  }

  async function pollMentioned(): Promise<void> {
    if (!active) return;
    if (pollingMentioned) {
      mentionPollAgain = true;
      return;
    }
    pollingMentioned = true;
    const generation = lifecycleGeneration;
    const runId = ++pollRunId;
    try {
      do {
        mentionPollAgain = false;
        const ctx = activeCtx;
        if (!ctx || !active || generation !== lifecycleGeneration || mentioned.size === 0) break;
        const due = selectDuePrRefs(
          [...mentioned.values()],
          mentionedStatus,
          mentionedInFlight,
          Date.now(),
          PR_POLL_INTERVAL_MS,
        );
        for (const ref of due) {
          if (!active || generation !== lifecycleGeneration) break;
          mentionedInFlight.add(ref.key);
          const requestedAt = Date.now();
          const previous = mentionedStatus.get(ref.key)?.value ?? null;
          // Record the request start time even on failure so errors do not trigger retry storms.
          mentionedStatus.set(ref.key, { at: requestedAt, value: previous });
          try {
            const data = await fetchPrData(`${ref.owner}/${ref.repo}`, String(ref.number), ctx.cwd);
            if (data && active && generation === lifecycleGeneration && mentioned.has(ref.key)) {
              mentionedStatus.set(ref.key, {
                at: requestedAt,
                value: {
                  n: data.number ?? ref.number,
                  url: data.url || ref.url,
                  color: computePrColor(data),
                },
              });
            }
          } finally {
            if (generation === lifecycleGeneration) {
              mentionedInFlight.delete(ref.key);
              tui?.requestRender();
            }
          }
        }
      } while (mentionPollAgain && active && generation === lifecycleGeneration);
    } finally {
      if (pollRunId === runId) pollingMentioned = false;
    }
  }

  async function refreshPr(ctx: ExtensionContext, maxAgeMs: number): Promise<void> {
    const git = getGitInfo(ctx.cwd);
    if (!git || !git.repoSlug || !git.branch) return;
    const key = `${ctx.cwd}::${git.branch}`;
    const cached = prCache.get(key);
    if (cached && Date.now() - cached.at < maxAgeMs) return;
    if (prInFlight.has(key)) return;

    prInFlight.add(key);
    try {
      const previous = cached?.value ?? null;
      const data = await fetchPrData(git.repoSlug, git.branch, ctx.cwd);
      const pr: PrInfo | null = data
        ? {
            n: data.number ?? 0,
            url: data.url ?? "",
            color: computePrColor(data),
          }
        : previous;
      prCache.set(key, { at: Date.now(), value: pr });
      tui?.requestRender();
    } finally {
      prInFlight.delete(key);
    }
  }

  function renderLine(ctx: ExtensionContext, branchFallback: string | null): string {
    const now = Date.now();
    const git = getGitInfo(ctx.cwd);
    const pr = git ? prCache.get(`${ctx.cwd}::${git.branch}`)?.value ?? null : null;
    const parts: string[] = [];

    let segment = "";
    if (pr) {
      const text = hyperlink(pr.url, `PR#${pr.n}`);
      const strike = pr.color === "purple" ? ANSI_STRIKETHROUGH : "";
      segment = COLORS[pr.color] + strike + text + RST;
    } else if (git?.branch) {
      const branch = git.branch.length > 24 ? `${git.branch.slice(0, 23)}…` : git.branch;
      segment = COLORS[git.dirty ? "yellow" : "cyan"] + branch + RST;
    } else if (branchFallback) {
      const branch = branchFallback.length > 24 ? `${branchFallback.slice(0, 23)}…` : branchFallback;
      segment = COLORS.cyan + branch + RST;
    }
    if (git?.name) {
      const repoText = git.name.length < 10 ? git.name : git.repo;
      parts.push(segment ? `${segment}@${BOLD}${repoText}${RST}` : `${BOLD}${repoText}${RST}`);
    } else if (segment) {
      parts.push(segment);
    }

    if (mentioned.size > 0) {
      parts.push(
        renderPrWidget([...mentioned.values()], (ref) => mentionedStatus.get(ref.key)?.value?.color ?? "blue"),
      );
    }

    const model = ctx.model;
    const modelId = model?.id ?? "";
    const usage = ctx.getContextUsage();
    let windowSize = model?.contextWindow && model.contextWindow > 0 ? model.contextWindow : usage?.contextWindow ?? 200_000;
    const autoCompactWindow = envInt("PI_AUTO_COMPACT_WINDOW") ?? envInt("CLAUDE_CODE_AUTO_COMPACT_WINDOW");
    if (autoCompactWindow) windowSize = Math.min(windowSize, autoCompactWindow);
    const hardMax = envInt("STATUSLINE_MAX_TOKENS");
    if (hardMax) windowSize = hardMax;
    const threshold = Number(process.env.AUTO_COMPACT_THRESHOLD ?? "");
    if (Number.isFinite(threshold) && threshold > 0) windowSize = Math.floor(windowSize * threshold);

    if (modelId) {
      parts.push(`${DIM}${modelAlias(modelId)}@${sizeLabel(windowSize)}${RST}`);
    }

    const tokens = usage?.tokens ?? null;
    const ctxText = tokens !== null ? `${String(Math.floor(tokens / 1000)).padStart(3, "0")}k` : "??k";
    const fill = tokens !== null ? tokens / windowSize : 0;
    const ctxColor = tokens === null ? DIM : fill < 0.7 ? COLORS.green : fill < 0.9 ? COLORS.yellow : COLORS.red;
    parts.push(`${ctxColor}${ctxText}/${Math.floor(windowSize / 1000)}k${RST}`);

    const elapsedMs = runStartedAt !== null ? now - runStartedAt : runElapsedMs;
    if (elapsedMs !== null) {
      parts.push(`${DIM}${formatElapsed(elapsedMs / 1000)}${RST}`);
    }

    const stats = sessionStats(ctx);
    if (stats.spend !== null) {
      const rounded = Math.round(stats.spend * 100) / 100;
      const text = `$${rounded.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      parts.push(`${costColor(rounded)}${text}${RST}`);
    }

    if (stats.promptTokens > 0 || stats.cacheHits > 0) {
      const percent =
        stats.promptTokens > 0 ? Math.max(0, Math.min(100, Math.round((stats.cacheHits / stats.promptTokens) * 100))) : 0;
      const cacheColor =
        percent === 0
          ? DIM
          : percent >= 70
            ? COLORS.green
            : percent >= 30
              ? COLORS.yellow
              : COLORS.red;
      parts.push(`${DIM}cache ${cacheColor}${percent}%${RST}`);
    }

    if (ratesFor(modelId)) {
      const nowDate = new Date(now);
      const edges = peakEdges(nowDate);
      if (edges.end) {
        parts.push(`${BOLD}${COLORS.red}PEAK HOURS ${formatHm((edges.end.getTime() - now) / 1000)}${RST}`);
      } else if (edges.start && (edges.start.getTime() - now) / 1000 < 2 * 3600) {
        parts.push(`${DIM}peak in ${formatHm((edges.start.getTime() - now) / 1000)}${RST}`);
      }
    }

    const sep = `${DIM} ⋅ ${RST}`;
    return ` ${parts.join(sep)} `;
  }

  function enable(ctx: ExtensionContext): void {
    disable();
    active = true;
    activeCtx = ctx;

    ctx.ui.setFooter((footerTui, _theme, footerData) => {
      tui = footerTui;
      return {
        invalidate() {},
        render(width: number): string[] {
          if (!active) return [];
          return [truncateToWidth(renderLine(ctx, footerData.getGitBranch()), width)];
        },
      };
    });

    if (scanSessionMentions(ctx)) {
      tui?.requestRender();
    }
    void pollMentioned();
    void refreshPr(ctx, 0);
    timer = setInterval(() => {
      if (!active || !activeCtx) return;
      void refreshPr(activeCtx, PR_POLL_INTERVAL_MS);
      void pollMentioned();
      tui?.requestRender();
    }, 1000);
  }

  function disable(ctx?: ExtensionContext): void {
    active = false;
    lifecycleGeneration++;
    pollRunId++;
    pollingMentioned = false;
    mentionPollAgain = false;
    mentionedInFlight.clear();
    activeCtx = undefined;
    tui = undefined;
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
    if (ctx) ctx.ui.setFooter(undefined);
  }

  return {
    enable,
    disable,
    stop() {
      disable();
      mentioned.clear();
      mentionedStatus.clear();
      mentionedInFlight.clear();
      runStartedAt = null;
      runElapsedMs = null;
    },
    refresh(ctx: ExtensionContext) {
      gitCache.delete(ctx.cwd);
      void refreshPr(ctx, PR_POLL_INTERVAL_MS);
      void pollMentioned();
      tui?.requestRender();
    },
    observe(value: unknown) {
      if (!active) return;
      if (!collectMentions(value)) return;
      tui?.requestRender();
      void pollMentioned();
    },
    agentStart() {
      if (runStartedAt === null) runStartedAt = Date.now();
      tui?.requestRender();
    },
    agentSettled() {
      if (runStartedAt !== null) {
        runElapsedMs = Date.now() - runStartedAt;
        runStartedAt = null;
      }
      tui?.requestRender();
    },
  };
}
