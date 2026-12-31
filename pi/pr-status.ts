export const PR_POLL_INTERVAL_MS = 30_000;
export const MAX_MENTIONED_PRS = 8;

export interface PrRef {
  owner: string;
  repo: string;
  number: number;
  url: string;
  key: string;
}

export type PrColor = "red" | "yellow" | "purple" | "lightGreen" | "darkGreen" | "blue";

export const PR_COLOR_ANSI: Record<PrColor, string> = {
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  purple: "\x1b[35m",
  blue: "\x1b[34m",
  lightGreen: "\x1b[92m",
  darkGreen: "\x1b[32m",
};

export const ANSI_STRIKETHROUGH = "\x1b[9m";
export const ANSI_RESET = "\x1b[0m";

export interface PrReviewAuthor {
  login?: string;
  __typename?: string;
  type?: string;
}

export interface PrReview {
  state?: string;
  author?: PrReviewAuthor | null;
  user?: PrReviewAuthor | null;
}

export interface PrCheck {
  __typename?: string;
  type?: string;
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string | null;
  state?: string;
}

export interface PrStatusData {
  number?: number;
  url?: string;
  state?: string;
  isDraft?: boolean;
  mergeable?: string;
  mergeStateStatus?: string;
  reviewDecision?: string;
  statusCheckRollup?: PrCheck[] | null;
  reviews?: PrReview[] | null;
}

export interface PrCacheStamp {
  at: number;
}

const URL_OWNER = "[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?";
const URL_REPO = "[A-Za-z0-9._-]+";

const FULL_PR_URL_RE = new RegExp(
  `(?<![A-Za-z0-9_.-])(?:https?:\\/\\/)?(?:www\\.)?github\\.com\\/(${URL_OWNER})\\/(${URL_REPO})\\/pull\\/(\\d+)(?![0-9A-Za-z_-])`,
  "gi",
);

const SHORT_PR_REF_RE = new RegExp(
  `(?<![A-Za-z0-9_./-])(${URL_OWNER})\\/(${URL_REPO})#(\\d+)(?![0-9A-Za-z_-])`,
  "g",
);

function isValidRepo(repo: string): boolean {
  return repo.length > 0 && repo !== "." && repo !== ".." && !repo.startsWith(".") && !repo.endsWith(".");
}

function makePrRef(owner: string, repo: string, rawNumber: string): PrRef | null {
  if (!owner || !isValidRepo(repo)) return null;
  const number = Number.parseInt(rawNumber, 10);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  return {
    owner,
    repo,
    number,
    url: `https://github.com/${owner}/${repo}/pull/${number}`,
    key: `${owner.toLowerCase()}/${repo.toLowerCase()}#${number}`,
  };
}

export function parsePrLinks(text: string): PrRef[] {
  if (!text) return [];
  const found: { index: number; ref: PrRef }[] = [];

  for (const match of text.matchAll(FULL_PR_URL_RE)) {
    const ref = makePrRef(match[1], match[2], match[3]);
    if (ref) found.push({ index: match.index ?? 0, ref });
  }
  for (const match of text.matchAll(SHORT_PR_REF_RE)) {
    const ref = makePrRef(match[1], match[2], match[3]);
    if (ref) found.push({ index: match.index ?? 0, ref });
  }

  found.sort((a, b) => a.index - b.index);
  const seen = new Set<string>();
  const refs: PrRef[] = [];
  for (const { ref } of found) {
    if (seen.has(ref.key)) continue;
    seen.add(ref.key);
    refs.push(ref);
  }
  return refs;
}

function skipValueKey(key: string): boolean {
  return (
    key === "data" ||
    key === "thinkingSignature" ||
    key === "textSignature" ||
    key === "thoughtSignature" ||
    key === "argumentsError"
  );
}

function collectStrings(value: unknown, out: string[], seen: WeakSet<object>, depth: number): void {
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (value === null || value === undefined || typeof value !== "object") return;
  if (depth > 10 || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, seen, depth + 1);
    return;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (skipValueKey(key)) continue;
    collectStrings(child, out, seen, depth + 1);
  }
}

/** Extract all unique PR references found in arbitrary message/event data. */
export function extractPrRefs(value: unknown): PrRef[] {
  if (typeof value === "string") return parsePrLinks(value);
  const strings: string[] = [];
  collectStrings(value, strings, new WeakSet<object>(), 0);
  const seen = new Set<string>();
  const refs: PrRef[] = [];
  for (const text of strings) {
    for (const ref of parsePrLinks(text)) {
      if (seen.has(ref.key)) continue;
      seen.add(ref.key);
      refs.push(ref);
    }
  }
  return refs;
}

const FAILING_CONCLUSIONS = new Set([
  "FAILURE",
  "ERROR",
  "CANCELLED",
  "TIMED_OUT",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
]);
const PENDING_STATES = new Set(["PENDING", "EXPECTED", "QUEUED", "IN_PROGRESS", "REQUESTED", "WAITING"]);

type CheckResult = "success" | "fail" | "pending" | "other";

function classifyCheck(check: PrCheck): CheckResult {
  const state = (check.state ?? "").toUpperCase();
  const status = (check.status ?? "").toUpperCase();
  const conclusion = (check.conclusion ?? "").toUpperCase();
  const isStatusContext =
    check.__typename === "StatusContext" ||
    (check.context !== undefined && !check.name && !check.status && !check.conclusion);

  if (isStatusContext || (state && !status && !conclusion)) {
    if (FAILING_CONCLUSIONS.has(state) || state === "FAILURE") return "fail";
    if (PENDING_STATES.has(state)) return "pending";
    if (state === "SUCCESS") return "success";
    return "other";
  }

  if (status && status !== "COMPLETED") return "pending";
  if (conclusion === "SUCCESS") return "success";
  if (FAILING_CONCLUSIONS.has(conclusion)) return "fail";
  if (PENDING_STATES.has(conclusion)) return "pending";
  if (!conclusion && status === "COMPLETED") return "other";
  return "other";
}

function reviewAuthor(review: PrReview): PrReviewAuthor | null {
  return review.author ?? review.user ?? null;
}

function reviewKey(review: PrReview, index: number): string {
  const author = reviewAuthor(review);
  const login = author?.login?.trim();
  return login ? login.toLowerCase() : `#${index}`;
}

function isBotAuthor(author: PrReviewAuthor | null): boolean {
  if (!author) return false;
  const login = (author.login ?? "").trim().toLowerCase();
  const kind = (author.__typename ?? author.type ?? "").trim().toLowerCase();
  if (kind === "bot" || kind === "botaccount") return true;
  if (kind === "user" || kind === "mannequin" || kind === "organization") return false;
  return login.endsWith("[bot]") || login.endsWith("-bot");
}

const DECISIVE_REVIEW_STATES = new Set(["APPROVED", "CHANGES_REQUESTED", "REJECTED", "DISMISSED"]);

function latestReviews(reviews: PrReview[] | null | undefined): PrReview[] {
  if (!reviews || reviews.length === 0) return [];
  const byAuthor = new Map<string, PrReview>();
  for (let i = 0; i < reviews.length; i++) {
    const review = reviews[i];
    const state = (review.state ?? "").toUpperCase();
    if (!DECISIVE_REVIEW_STATES.has(state)) continue;
    byAuthor.set(reviewKey(review, i), review);
  }
  return [...byAuthor.values()].filter(
    (review) => (review.state ?? "").toUpperCase() !== "DISMISSED",
  );
}

function hasChangesRequested(data: PrStatusData, reviews: PrReview[]): boolean {
  const decision = (data.reviewDecision ?? "").toUpperCase();
  if (decision === "CHANGES_REQUESTED" || decision === "REJECTED") return true;
  return reviews.some((review) => {
    const state = (review.state ?? "").toUpperCase();
    return state === "CHANGES_REQUESTED" || state === "REJECTED";
  });
}

function hasHumanApproval(data: PrStatusData, reviews: PrReview[]): boolean {
  const decision = (data.reviewDecision ?? "").toUpperCase();
  const approved = reviews.filter((review) => (review.state ?? "").toUpperCase() === "APPROVED");
  const humanApproved = approved.some((review) => !isBotAuthor(reviewAuthor(review)));
  if (humanApproved) return true;
  if (decision !== "APPROVED") return false;
  // Preserve compatibility with reviewDecision-only data, but if reviews are present
  // and none of them is a human approval, do not treat the PR as human-approved.
  if ((data.reviews?.length ?? 0) > 0) return false;
  return true;
}

/**
 * Compute PR color from `gh pr view` JSON.
 * Priority: merged -> purple, failing checks / conflict / request changes / closed -> red,
 * in-progress checks (including BLOCKED with pending checks) -> yellow, all checks green -> light green,
 * all green + human approval -> dark green, otherwise blue.
 */
export function computePrColor(data: PrStatusData): PrColor {
  const state = (data.state ?? "").toUpperCase();
  if (state === "MERGED") return "purple";

  const checks = (data.statusCheckRollup ?? []).map(classifyCheck);
  const mergeable = (data.mergeable ?? "").toUpperCase();
  const mergeState = (data.mergeStateStatus ?? "").toUpperCase();
  const conflict = mergeable === "CONFLICTING" || mergeState === "DIRTY";
  const reviews = latestReviews(data.reviews);
  const changesRequested = hasChangesRequested(data, reviews);

  if (checks.some((check) => check === "fail")) return "red";
  if (conflict || changesRequested || state === "CLOSED") {
    return "red";
  }
  if (checks.some((check) => check === "pending")) return "yellow";
  if (data.isDraft || mergeState === "UNSTABLE") return "yellow";

  const allSuccess = checks.length > 0 && checks.every((check) => check === "success");
  if (allSuccess) {
    return hasHumanApproval(data, reviews) ? "darkGreen" : "lightGreen";
  }
  return "blue";
}

export interface RecordMentionedResult {
  added: number;
  evicted: string[];
}

/** Insert PR mentions preserving first-mention order and evicting the oldest beyond `max`. */
export function recordMentionedRefs(
  store: Map<string, PrRef>,
  refs: readonly PrRef[],
  max = MAX_MENTIONED_PRS,
): RecordMentionedResult {
  let added = 0;
  for (const ref of refs) {
    if (store.has(ref.key)) continue;
    store.set(ref.key, ref);
    added++;
  }
  const evicted: string[] = [];
  while (store.size > Math.max(1, max)) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
    evicted.push(oldest);
  }
  return { added, evicted };
}

export function prLabel(ref: PrRef): string {
  return `${ref.repo.charAt(0)}#${ref.number}`;
}

export function hyperlink(url: string, text: string): string {
  return url ? `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\` : text;
}

export function renderPrWidget(refs: readonly PrRef[], colorOf: (ref: PrRef) => PrColor): string {
  return refs
    .map((ref) => {
      const prColor = colorOf(ref);
      const color = PR_COLOR_ANSI[prColor];
      const strike = prColor === "purple" ? ANSI_STRIKETHROUGH : "";
      return `${color}${strike}${hyperlink(ref.url, prLabel(ref))}${ANSI_RESET}`;
    })
    .join(" ");
}

export function selectDuePrRefs(
  refs: readonly PrRef[],
  cache: ReadonlyMap<string, PrCacheStamp>,
  inFlight: ReadonlySet<string>,
  now: number,
  intervalMs = PR_POLL_INTERVAL_MS,
): PrRef[] {
  if (refs.length === 0) return [];
  return refs.filter((ref) => {
    if (inFlight.has(ref.key)) return false;
    const cached = cache.get(ref.key);
    return !cached || now - cached.at >= intervalMs;
  });
}
