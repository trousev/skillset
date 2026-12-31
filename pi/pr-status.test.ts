import assert from "node:assert/strict";
import test from "node:test";
import {
  computePrColor,
  extractPrRefs,
  ANSI_STRIKETHROUGH,
  hyperlink,
  parsePrLinks,
  PR_COLOR_ANSI,
  MAX_MENTIONED_PRS,
  PR_POLL_INTERVAL_MS,
  prLabel,
  recordMentionedRefs,
  renderPrWidget,
  selectDuePrRefs,
  type PrRef,
  type PrStatusData,
} from "./pr-status.ts";

const GREEN_CHECKS = [
  { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" },
  { __typename: "StatusContext", context: "ci", state: "SUCCESS" },
];

function status(overrides: Partial<PrStatusData> = {}): PrStatusData {
  return {
    number: 123,
    url: "https://github.com/owner/repo/pull/123",
    state: "OPEN",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    statusCheckRollup: GREEN_CHECKS,
    reviews: [],
    ...overrides,
  };
}

test("parsePrLinks parses github PR URLs with suffixes and punctuation", () => {
  const refs = parsePrLinks(
    "See https://github.com/acme/chrome-devtools/pull/31/files#diff-abc and https://www.github.com/acme/skillset/pull/123?foo=bar.",
  );
  assert.deepEqual(
    refs.map((r) => [r.owner, r.repo, r.number, r.url]),
    [
      ["acme", "chrome-devtools", 31, "https://github.com/acme/chrome-devtools/pull/31"],
      ["acme", "skillset", 123, "https://github.com/acme/skillset/pull/123"],
    ],
  );
});

test("parsePrLinks deduplicates case-insensitively and preserves first occurrence", () => {
  const refs = parsePrLinks(
    "acme/skillset#123 https://github.com/ACME/Skillset/pull/123/comments ACME/SKILLSET#123",
  );
  assert.equal(refs.length, 1);
  assert.equal(refs[0].key, "acme/skillset#123");
  assert.equal(refs[0].url, "https://github.com/acme/skillset/pull/123");
});

test("parsePrLinks supports owner/repo#N shorthand and ignores garbage", () => {
  const refs = parsePrLinks(
    [
      "owner/repo#7",
      "not-a-pr owner/repo#abc",
      "https://github.com/owner/repo/issues/8",
      "https://github.com/owner/repo/pull/9x",
      "https://github.com/owner/repo/pull/0",
      "https://gitlab.com/owner/repo/pull/10",
      "foo/..#11",
    ].join("\n"),
  );
  assert.deepEqual(
    refs.map((r) => r.key),
    ["owner/repo#7"],
  );
});

test("extractPrRefs scans nested message, tool args and tool result data", () => {
  const event = {
    role: "assistant",
    content: [
      { type: "text", text: "Checking https://github.com/acme/skillset/pull/12/files" },
      { type: "toolCall", name: "bash", arguments: { command: "gh pr view acme/chrome-devtools#31" } },
    ],
    result: { content: [{ type: "text", text: "merged https://github.com/acme/app/pull/4" }] },
  };
  assert.deepEqual(
    extractPrRefs(event).map((r) => r.key),
    ["acme/skillset#12", "acme/chrome-devtools#31", "acme/app#4"],
  );
});

test("computePrColor maps checks, conflicts, reviews and approvals", () => {
  // Failing checks dominate everything else.
  assert.equal(
    computePrColor(
      status({
        mergeable: "CONFLICTING",
        reviewDecision: "CHANGES_REQUESTED",
        statusCheckRollup: [...GREEN_CHECKS, { __typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE" }],
      }),
    ),
    "red",
  );
  assert.equal(
    computePrColor(status({ statusCheckRollup: [{ __typename: "StatusContext", state: "ERROR" }] })),
    "red",
  );
  assert.equal(
    computePrColor(status({ statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "CANCELLED" }] })),
    "red",
  );

  // Merge conflicts and request changes are red.
  assert.equal(computePrColor(status({ mergeable: "CONFLICTING" })), "red");
  assert.equal(computePrColor(status({ mergeStateStatus: "DIRTY" })), "red");
  assert.equal(computePrColor(status({ reviewDecision: "CHANGES_REQUESTED" })), "red");
  assert.equal(computePrColor(status({ reviews: [{ state: "CHANGES_REQUESTED", author: { login: "alice" } }] })), "red");

  // Any pending check is yellow, even alongside green checks.
  assert.equal(
    computePrColor(status({ statusCheckRollup: [...GREEN_CHECKS, { __typename: "CheckRun", status: "IN_PROGRESS" }] })),
    "yellow",
  );
  assert.equal(
    computePrColor(status({ statusCheckRollup: [{ __typename: "StatusContext", state: "PENDING" }] })),
    "yellow",
  );

  // Completed green checks -> light green.
  assert.equal(computePrColor(status()), "lightGreen");

  // All green + human approval -> dark green.
  assert.equal(computePrColor(status({ reviewDecision: "APPROVED" })), "darkGreen");
  assert.equal(
    computePrColor(status({ reviews: [{ state: "APPROVED", author: { login: "alice", __typename: "User" } }] })),
    "darkGreen",
  );
  assert.equal(
    computePrColor(
      status({
        reviews: [
          { state: "APPROVED", author: { login: "alice", __typename: "User" } },
          { state: "COMMENTED", author: { login: "alice", __typename: "User" } },
        ],
      }),
    ),
    "darkGreen",
  );

  // Bot approvals alone do not produce dark green.
  assert.equal(
    computePrColor(status({ reviews: [{ state: "APPROVED", author: { login: "dependabot[bot]", __typename: "Bot" } }] })),
    "lightGreen",
  );
  assert.equal(
    computePrColor(
      status({
        reviewDecision: "APPROVED",
        reviews: [{ state: "APPROVED", author: { login: "ci[bot]", __typename: "Bot" } }],
      }),
    ),
    "lightGreen",
  );

  // Merged is purple with highest priority, regardless of checks/conflicts/draft/reviews.
  assert.equal(computePrColor(status({ state: "MERGED" })), "purple");
  assert.equal(computePrColor(status({ state: "MERGED", reviewDecision: "APPROVED" })), "purple");
  assert.equal(
    computePrColor(
      status({
        state: "MERGED",
        mergeable: "CONFLICTING",
        mergeStateStatus: "DIRTY",
        isDraft: true,
        reviewDecision: "CHANGES_REQUESTED",
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE" }],
      }),
    ),
    "purple",
  );
  // Closed/draft/UNSTABLE states never render as green.
  assert.equal(computePrColor(status({ state: "CLOSED" })), "red");
  assert.equal(computePrColor(status({ isDraft: true, reviewDecision: "APPROVED" })), "yellow");
  assert.equal(computePrColor(status({ mergeStateStatus: "UNSTABLE" })), "yellow");

  // BLOCKED alone is not an error: pending checks stay yellow, green checks stay green.
  assert.equal(
    computePrColor(
      status({
        mergeStateStatus: "BLOCKED",
        statusCheckRollup: [...GREEN_CHECKS, { __typename: "CheckRun", status: "IN_PROGRESS" }],
      }),
    ),
    "yellow",
  );
  assert.equal(computePrColor(status({ mergeStateStatus: "BLOCKED" })), "lightGreen");

  // Explicitly typed human accounts ending in -bot still count as human.
  assert.equal(
    computePrColor(status({ reviews: [{ state: "APPROVED", author: { login: "alice-bot", __typename: "User" } }] })),
    "darkGreen",
  );
  // Untyped legacy bot logins stay filtered, and non-empty reviews without a human approval do not count.
  assert.equal(
    computePrColor(status({ reviews: [{ state: "APPROVED", author: { login: "ci-bot" } }] })),
    "lightGreen",
  );
  assert.equal(
    computePrColor(
      status({
        reviewDecision: "APPROVED",
        reviews: [{ state: "COMMENTED", author: { login: "alice", __typename: "User" } }],
      }),
    ),
    "lightGreen",
  );

  // Neutral/skipped or missing checks are not "all success".
  assert.equal(
    computePrColor(status({ statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "NEUTRAL" }] })),
    "blue",
  );
  assert.equal(computePrColor(status({ statusCheckRollup: [] })), "blue");
});

test("pr labels, hyperlinks and widget rendering use the shared color palette", () => {
  const refs: PrRef[] = parsePrLinks(
    "https://github.com/acme/skillset/pull/123 https://github.com/acme/chrome-devtools/pull/31",
  );
  assert.equal(prLabel(refs[0]), "s#123");
  assert.equal(prLabel(refs[1]), "c#31");
  assert.equal(
    hyperlink("https://github.com/acme/skillset/pull/123", "s#123"),
    "\x1b]8;;https://github.com/acme/skillset/pull/123\x1b\\s#123\x1b]8;;\x1b\\",
  );
  const widget = renderPrWidget(refs, (ref) => (ref.number === 123 ? "red" : "darkGreen"));
  assert.equal(PR_COLOR_ANSI.purple, "\x1b[35m");
  assert.equal(ANSI_STRIKETHROUGH, "\x1b[9m");
  assert.ok(widget.includes(`${PR_COLOR_ANSI.red}\x1b]8;;https://github.com/acme/skillset/pull/123`));
  assert.ok(widget.includes(`${PR_COLOR_ANSI.darkGreen}\x1b]8;;https://github.com/acme/chrome-devtools/pull/31`));
  assert.ok(widget.includes("s#123\x1b]8;;\x1b\\\x1b[0m"));
  assert.ok(widget.includes("\x1b[0m \x1b[32m"));
  assert.ok(!widget.includes(ANSI_STRIKETHROUGH));

  const mergedWidget = renderPrWidget(refs, (ref) => (ref.number === 123 ? "purple" : "darkGreen"));
  assert.ok(
    mergedWidget.includes(
      `${PR_COLOR_ANSI.purple}${ANSI_STRIKETHROUGH}\x1b]8;;https://github.com/acme/skillset/pull/123\x1b\\s#123\x1b]8;;\x1b\\\x1b[0m`,
    ),
  );
  assert.ok(!mergedWidget.includes(`${ANSI_STRIKETHROUGH}\x1b[32m`));
});

test("selectDuePrRefs polls each PR no more than once per interval and skips in-flight", () => {
  const refs = parsePrLinks("https://github.com/acme/skillset/pull/1 https://github.com/acme/skillset/pull/2");
  assert.equal(PR_POLL_INTERVAL_MS, 30_000);
  assert.deepEqual(selectDuePrRefs([], new Map(), new Set(), 0), []);

  const cache = new Map<string, { at: number }>();
  assert.deepEqual(
    selectDuePrRefs(refs, cache, new Set(), 1000).map((r) => r.number),
    [1, 2],
  );

  cache.set(refs[0].key, { at: 1000 });
  cache.set(refs[1].key, { at: 1000 });
  assert.deepEqual(selectDuePrRefs(refs, cache, new Set(), 30_999), []);
  assert.deepEqual(
    selectDuePrRefs(refs, cache, new Set(), 31_000).map((r) => r.number),
    [1, 2],
  );

  assert.deepEqual(
    selectDuePrRefs(refs, cache, new Set([refs[0].key]), 31_000).map((r) => r.number),
    [2],
  );
});

test("recordMentionedRefs preserves mention order and evicts the oldest refs", () => {
  const makeRef = (n: number): PrRef => ({
    owner: "acme",
    repo: "skillset",
    number: n,
    url: `https://github.com/acme/skillset/pull/${n}`,
    key: `acme/skillset#${n}`,
  });

  assert.equal(MAX_MENTIONED_PRS, 8);
  const store = new Map<string, PrRef>();
  const first = recordMentionedRefs(store, [makeRef(1), makeRef(2), makeRef(1)], 3);
  assert.deepEqual(first, { added: 2, evicted: [] });
  assert.deepEqual([...store.values()].map((r) => r.number), [1, 2]);

  // Re-mentioning an existing PR does not change its order.
  assert.deepEqual(recordMentionedRefs(store, [makeRef(1)], 3), { added: 0, evicted: [] });
  assert.deepEqual([...store.values()].map((r) => r.number), [1, 2]);

  // New mentions append; the earliest mention is evicted first.
  assert.deepEqual(recordMentionedRefs(store, [makeRef(3), makeRef(4)], 3), {
    added: 2,
    evicted: ["acme/skillset#1"],
  });
  assert.deepEqual([...store.values()].map((r) => r.number), [2, 3, 4]);

  // Default limit caps unique mentions.
  const bounded = new Map<string, PrRef>();
  for (let n = 1; n <= 12; n++) recordMentionedRefs(bounded, [makeRef(n)]);
  assert.equal(bounded.size, MAX_MENTIONED_PRS);
  assert.deepEqual([...bounded.values()].map((r) => r.number), [5, 6, 7, 8, 9, 10, 11, 12]);
});
