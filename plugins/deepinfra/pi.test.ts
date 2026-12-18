import assert from "node:assert/strict";
import test from "node:test";
import deepInfraPlugin, {
  DEEPINFRA_BASE_URL,
  DEEPINFRA_CATALOG_URL,
  DEEPINFRA_OPENAI_MODELS_URL,
  DEEPINFRA_PROVIDER_ID,
  MAX_OUTPUT_TOKENS,
  mapDeepInfraModels,
  refreshDeepInfraModels,
  restoreStoredDeepInfraModels,
} from "./pi.ts";

function fakePi() {
  const registrations: Array<{ name: string; config: any }> = [];
  const pi = {
    registerProvider(name: string, config: any) {
      registrations.push({ name, config });
    },
  };
  return { pi: pi as any, registrations };
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const STORED_MODEL = {
  type: "chat",
  id: "test/stored-chat",
  name: "test/stored-chat",
  reasoning: false,
  input: ["text"],
  cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 32_768,
  maxTokens: 4_096,
};

function publicFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init);
  }) as typeof fetch;
}

function fakeRefreshContext(
  options: {
    stored?: unknown;
    allowNetwork?: boolean;
    signal?: AbortSignal;
    baseUrl?: string;
  } = {},
) {
  const publications: any[] = [];
  const context = {
    signal: options.signal ?? new AbortController().signal,
    allowNetwork: options.allowNetwork ?? true,
    baseUrl: options.baseUrl ?? DEEPINFRA_BASE_URL,
    stored: options.stored,
    publish: async (publication: any) => {
      publications.push(publication);
      return true;
    },
  };
  return { context, publications };
}

const OPENAI_FIXTURE = {
  object: "list",
  data: [
    {
      id: "test/model-a",
      object: "model",
      metadata: {
        context_length: 1_048_576,
        max_tokens: 1_048_576,
        pricing: { input_tokens: 1.3, output_tokens: 2.6, cache_read_tokens: 0.1 },
        tags: ["chat", "prompt_cache", "reasoning"],
      },
    },
    {
      id: "test/vision-small-output",
      object: "model",
      metadata: {
        context_length: 131_072,
        max_tokens: 8_192,
        pricing: { input_tokens: 0.2, output_tokens: 0.8 },
        tags: ["chat", "vlm", "vision"],
      },
    },
    {
      id: "test/catalog-enriched",
      object: "model",
      metadata: {
        context_length: 262_144,
        max_tokens: 262_144,
        pricing: { input_tokens: 0.1, output_tokens: 0.4 },
        tags: ["chat"],
      },
    },
    {
      id: "test/embedding-model",
      object: "model",
      metadata: {
        context_length: 512,
        max_tokens: 512,
        pricing: { input_tokens: 0.01, output_tokens: 0 },
        tags: ["embed"],
      },
    },
    {
      id: "test/deprecated-chat",
      object: "model",
      metadata: {
        context_length: 32_768,
        max_tokens: 32_768,
        pricing: { input_tokens: 0.1, output_tokens: 0.2 },
        tags: ["chat"],
      },
    },
    {
      id: "test/replaced-chat",
      object: "model",
      metadata: {
        context_length: 32_768,
        max_tokens: 32_768,
        pricing: { input_tokens: 0.1, output_tokens: 0.2 },
        tags: ["chat"],
      },
    },
  ],
};

const CATALOG_FIXTURE = [
  {
    model_name: "test/model-a",
    type: "text-generation",
    tags: ["tools", "reasoning", "json"],
    max_tokens: 1_048_576,
    deprecated: null,
    replaced_by: null,
    pricing: {
      type: "tokens",
      cents_per_input_token: 0.00013,
      cents_per_output_token: 0.00026,
      rate_per_input_token_cached: 0.07692308,
    },
  },
  {
    model_name: "test/catalog-enriched",
    type: "text-generation",
    tags: ["tools", "multimodal", "reasoning"],
    max_tokens: 262_144,
    deprecated: null,
    replaced_by: null,
    pricing: {
      type: "tokens",
      cents_per_input_token: 0.00001,
      cents_per_output_token: 0.00004,
    },
  },
  {
    model_name: "test/deprecated-chat",
    type: "text-generation",
    tags: ["tools"],
    max_tokens: 32_768,
    deprecated: 1_799_616_674,
    replaced_by: null,
  },
  {
    model_name: "test/replaced-chat",
    type: "text-generation",
    tags: ["tools"],
    max_tokens: 32_768,
    deprecated: null,
    replaced_by: "test/new-chat",
  },
  {
    model_name: "test/image-model",
    type: "text-to-image",
    tags: ["openai"],
    max_tokens: null,
    deprecated: null,
    replaced_by: null,
  },
];

test("plugin dynamically discovers models at startup and registers the provider without hardcoded models", async () => {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetchImpl = publicFetch((url, init) => {
    calls.push({ url, init });
    if (url === DEEPINFRA_OPENAI_MODELS_URL) return jsonResponse(OPENAI_FIXTURE);
    if (url === DEEPINFRA_CATALOG_URL) return jsonResponse(CATALOG_FIXTURE);
    throw new Error(`unexpected URL: ${url}`);
  });

  const { pi, registrations } = fakePi();
  await deepInfraPlugin(pi, { fetchImpl });

  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((call) => call.url).sort(), [DEEPINFRA_CATALOG_URL, DEEPINFRA_OPENAI_MODELS_URL].sort());
  assert.equal(registrations.length, 1);
  const [{ name, config }] = registrations;
  assert.equal(name, "deepinfra");
  assert.equal(name, DEEPINFRA_PROVIDER_ID);
  assert.equal(config.name, "DeepInfra");
  assert.equal(config.baseUrl, DEEPINFRA_BASE_URL);
  assert.equal(config.baseUrl, "https://api.deepinfra.com/v1/openai");
  assert.equal(config.apiKey, "$DEEPINFRA_API_KEY");
  assert.equal(config.api, "openai-completions");
  assert.equal(typeof config.refreshModels, "function");

  assert.deepEqual(
    config.models.map((entry: any) => entry.id).sort(),
    ["test/catalog-enriched", "test/model-a", "test/vision-small-output"],
  );
  for (const entry of config.models) {
    assert.equal(entry.type, "chat");
    assert.ok(entry.id);
    assert.ok(entry.name);
    assert.ok(entry.contextWindow > 0);
    assert.ok(entry.maxTokens > 0);
    assert.ok(entry.maxTokens <= MAX_OUTPUT_TOKENS);
    assert.ok(entry.maxTokens < entry.contextWindow);
    assert.ok(entry.cost.input >= 0);
    assert.ok(entry.cost.output >= 0);
    assert.ok(entry.cost.cacheRead >= 0);
    assert.ok(entry.cost.cacheWrite >= 0);
    assert.ok(entry.input.includes("text"));
  }

  // Offline refresh after live startup discovery keeps the fresh live list instead of stale stored data,
  // and persists the initial live snapshot once.
  const offline = fakeRefreshContext({ stored: { models: [STORED_MODEL] }, allowNetwork: false });
  const offlineModels = await config.refreshModels(offline.context);
  assert.deepEqual(
    offlineModels.map((entry: any) => entry.id).sort(),
    ["test/catalog-enriched", "test/model-a", "test/vision-small-output"],
  );
  assert.equal(offline.publications.length, 1);
  assert.deepEqual(
    offline.publications[0].persist.models.map((entry: any) => entry.id).sort(),
    ["test/catalog-enriched", "test/model-a", "test/vision-small-output"],
  );
  assert.equal(typeof offline.publications[0].persist.checkedAt, "number");
  assert.equal(calls.length, 2);

  const secondOffline = fakeRefreshContext({ stored: { models: [STORED_MODEL] }, allowNetwork: false });
  await config.refreshModels(secondOffline.context);
  assert.equal(secondOffline.publications.length, 0);
  assert.equal(calls.length, 2);
});

test("plugin registers an empty model list when live discovery returns an empty catalog", async () => {
  const fetchImpl = publicFetch((url) => {
    if (url === DEEPINFRA_OPENAI_MODELS_URL) return jsonResponse({ object: "list", data: [] });
    if (url === DEEPINFRA_CATALOG_URL) return jsonResponse([]);
    throw new Error(`unexpected URL: ${url}`);
  });

  const { pi, registrations } = fakePi();
  await deepInfraPlugin(pi, { fetchImpl });
  const config = registrations[0].config;
  assert.deepEqual(config.models, []);

  const live = fakeRefreshContext({ stored: { models: [STORED_MODEL] }, allowNetwork: true });
  const refreshed = await config.refreshModels(live.context);
  assert.deepEqual(refreshed, []);
  assert.equal(live.publications.length, 1);
  assert.deepEqual(live.publications[0].persist.models, []);
});

test("plugin registers empty models gracefully when discovery fails with no stored cache", async () => {
  let fetchCalls = 0;
  const fetchImpl = publicFetch(() => {
    fetchCalls++;
    throw new Error("network down");
  });

  const { pi, registrations } = fakePi();
  await deepInfraPlugin(pi, { fetchImpl });
  assert.equal(fetchCalls, 2);
  const config = registrations[0].config;
  assert.deepEqual(config.models, []);

  const refresh = fakeRefreshContext({ allowNetwork: true });
  const models = await config.refreshModels(refresh.context);
  assert.equal(fetchCalls, 4);
  assert.deepEqual(models, []);
  assert.equal(refresh.publications.length, 0);
});

test("refreshModels restores the stored live catalog when initial discovery fails", async () => {
  const fetchImpl = publicFetch(() => {
    throw new Error("network down");
  });

  const { pi, registrations } = fakePi();
  await deepInfraPlugin(pi, { fetchImpl });
  const config = registrations[0].config;
  assert.deepEqual(config.models, []);

  const offline = fakeRefreshContext({ stored: { models: [STORED_MODEL] }, allowNetwork: false });
  const models = await config.refreshModels(offline.context);
  assert.deepEqual(
    models.map((entry: any) => entry.id),
    ["test/stored-chat"],
  );
  assert.equal(offline.publications.length, 0);
});

test("plugin skips startup discovery in Pi offline mode and relies on stored catalog restoration", async (t) => {
  const previousOffline = process.env.PI_OFFLINE;
  process.env.PI_OFFLINE = "1";
  t.after(() => {
    if (previousOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = previousOffline;
  });

  let fetchCalls = 0;
  const fetchImpl = publicFetch(() => {
    fetchCalls++;
    throw new Error("network should not be called offline");
  });

  const { pi, registrations } = fakePi();
  await deepInfraPlugin(pi, { fetchImpl });
  assert.equal(fetchCalls, 0);
  const config = registrations[0].config;
  assert.deepEqual(config.models, []);

  const offline = fakeRefreshContext({ stored: { models: [STORED_MODEL] }, allowNetwork: false });
  const models = await config.refreshModels(offline.context);
  assert.deepEqual(
    models.map((entry: any) => entry.id),
    ["test/stored-chat"],
  );
  assert.equal(offline.publications.length, 0);
});

test("mapDeepInfraModels maps chat metadata, filters non-chat and deprecated models, and enriches from catalog", () => {
  const models = mapDeepInfraModels(OPENAI_FIXTURE, CATALOG_FIXTURE);
  const byId = new Map(models.map((entry) => [entry.id, entry]));

  assert.deepEqual(
    [...byId.keys()].sort(),
    ["test/catalog-enriched", "test/model-a", "test/vision-small-output"],
  );

  const modelA = byId.get("test/model-a")!;
  assert.equal(modelA.contextWindow, 1_048_576);
  assert.equal(modelA.maxTokens, MAX_OUTPUT_TOKENS);
  assert.equal(modelA.maxTokens < modelA.contextWindow, true);
  assert.equal(modelA.reasoning, true);
  assert.deepEqual(modelA.input, ["text"]);
  assert.deepEqual(modelA.cost, { input: 1.3, output: 2.6, cacheRead: 0.1, cacheWrite: 0 });

  // A smaller reported output limit is kept instead of the shared cap.
  const vision = byId.get("test/vision-small-output")!;
  assert.equal(vision.contextWindow, 131_072);
  assert.equal(vision.maxTokens, 8_192);
  assert.equal(vision.reasoning, false);
  assert.deepEqual(vision.input, ["text", "image"]);

  // Catalog tags add tools/vision/reasoning metadata; tools are not a Pi model field,
  // but they still belong to the chat model and do not break filtering.
  const enriched = byId.get("test/catalog-enriched")!;
  assert.equal(enriched.contextWindow, 262_144);
  assert.equal(enriched.maxTokens, MAX_OUTPUT_TOKENS);
  assert.equal(enriched.reasoning, true);
  assert.deepEqual(enriched.input, ["text", "image"]);
  assert.deepEqual(enriched.cost, { input: 0.1, output: 0.4, cacheRead: 0, cacheWrite: 0 });
});

test("mapDeepInfraModels uses the public catalog when the OpenAI model list is unavailable and converts list pricing", () => {
  const catalog = [
    {
      model_name: "test/catalog-chat",
      type: "text-generation",
      tags: ["openai", "tools", "multimodal", "reasoning"],
      max_tokens: 1_000_000,
      deprecated: null,
      replaced_by: null,
      pricing: {
        type: "tokens",
        cents_per_input_token: 0.0002,
        cents_per_output_token: 0.0006,
        rate_per_input_token_cached: 0.5,
      },
    },
    {
      model_name: "test/old-chat",
      type: "text-generation",
      tags: ["tools"],
      max_tokens: 32_768,
      deprecated: 1_799_616_674,
      replaced_by: null,
    },
    {
      model_name: "test/embedding-model",
      type: "embeddings",
      tags: [],
      max_tokens: 512,
    },
  ];

  const models = mapDeepInfraModels(undefined, catalog);
  assert.equal(models.length, 1);
  const [entry] = models;
  assert.equal(entry.id, "test/catalog-chat");
  assert.equal(entry.contextWindow, 1_000_000);
  assert.equal(entry.maxTokens, MAX_OUTPUT_TOKENS);
  assert.equal(entry.reasoning, true);
  assert.deepEqual(entry.input, ["text", "image"]);
  assert.deepEqual(entry.cost, { input: 2, output: 6, cacheRead: 1, cacheWrite: 0 });
});

test("mapDeepInfraModels guards against missing or absurd metadata", () => {
  const models = mapDeepInfraModels({
    data: [
      {
        id: "test/no-metadata",
        metadata: {
          context_length: -1,
          max_tokens: 999_999_999,
          pricing: { input_tokens: -5, output_tokens: "bad" },
          tags: ["chat"],
        },
      },
      {
        id: "test/absurd-context",
        metadata: {
          context_length: 999_999_999_999,
          max_tokens: 999_999_999_999,
          tags: ["chat"],
        },
      },
    ],
  });

  const noMetadata = models.find((entry) => entry.id === "test/no-metadata")!;
  assert.equal(noMetadata.contextWindow, 128_000);
  assert.equal(noMetadata.maxTokens, MAX_OUTPUT_TOKENS);
  assert.deepEqual(noMetadata.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

  const absurd = models.find((entry) => entry.id === "test/absurd-context")!;
  assert.ok(absurd.contextWindow > 0);
  assert.ok(absurd.contextWindow <= 10_000_000);
  assert.equal(absurd.maxTokens, MAX_OUTPUT_TOKENS);
});

test("refreshDeepInfraModels fetches both public endpoints without auth and returns mapped models", async () => {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const controller = new AbortController();
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    if (url === DEEPINFRA_OPENAI_MODELS_URL) return jsonResponse(OPENAI_FIXTURE);
    if (url === DEEPINFRA_CATALOG_URL) return jsonResponse(CATALOG_FIXTURE);
    throw new Error(`unexpected URL: ${url}`);
  }) as typeof fetch;

  const models = await refreshDeepInfraModels({ signal: controller.signal, fetchImpl });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((call) => call.url).sort(), [DEEPINFRA_CATALOG_URL, DEEPINFRA_OPENAI_MODELS_URL].sort());
  for (const call of calls) {
    assert.ok(call.init?.signal instanceof AbortSignal);
    const headers = call.init?.headers as Record<string, string>;
    assert.equal(headers.accept, "application/json");
    assert.equal(Object.keys(headers).some((key) => key.toLowerCase() === "authorization"), false);
  }
  assert.deepEqual(
    models.map((entry) => entry.id).sort(),
    ["test/catalog-enriched", "test/model-a", "test/vision-small-output"],
  );
});

test("refreshDeepInfraModels returns stored or empty models on failures, partial failures, and aborts", async () => {
  let fetchCalls = 0;
  const failingFetch = publicFetch(() => {
    fetchCalls++;
    throw new Error("network down");
  });

  const failed = await refreshDeepInfraModels({ fetchImpl: failingFetch });
  assert.equal(fetchCalls, 2);
  assert.deepEqual(failed, []);

  const failedWithStored = await refreshDeepInfraModels({
    fetchImpl: failingFetch,
    storedModels: [STORED_MODEL],
  });
  assert.equal(fetchCalls, 4);
  assert.deepEqual(
    failedWithStored.map((entry) => entry.id),
    ["test/stored-chat"],
  );

  // A non-OK response is a failure for that endpoint, but the other endpoint can still supply models.
  const partialFetch = publicFetch((url) => {
    if (url === DEEPINFRA_OPENAI_MODELS_URL) return jsonResponse({ error: "down" }, 503);
    return jsonResponse([
      {
        model_name: "test/from-catalog",
        type: "text-generation",
        tags: ["tools"],
        max_tokens: 65_536,
        pricing: { cents_per_input_token: 0.0001, cents_per_output_token: 0.0002 },
      },
    ]);
  });
  const partial = await refreshDeepInfraModels({ fetchImpl: partialFetch });
  assert.deepEqual(
    partial.map((entry) => entry.id),
    ["test/from-catalog"],
  );

  const controller = new AbortController();
  controller.abort();
  let abortedFetchCalls = 0;
  const aborted = await refreshDeepInfraModels({
    signal: controller.signal,
    fetchImpl: publicFetch(() => {
      abortedFetchCalls++;
      throw new Error("should not fetch after abort");
    }),
    storedModels: [STORED_MODEL],
  });
  assert.equal(abortedFetchCalls, 0);
  assert.deepEqual(
    aborted.map((entry) => entry.id),
    ["test/stored-chat"],
  );

  const abortedWithoutCache = await refreshDeepInfraModels({
    signal: controller.signal,
    fetchImpl: publicFetch(() => {
      abortedFetchCalls++;
      throw new Error("should not fetch after abort");
    }),
  });
  assert.equal(abortedFetchCalls, 0);
  assert.deepEqual(abortedWithoutCache, []);
});

test("refreshModels restores stored models offline, persists live catalog updates, and keeps last live models on failure", async () => {
  const { pi, registrations } = fakePi();
  let networkAvailable = false;
  let fetchCalls = 0;
  const fetchImpl = publicFetch((url) => {
    fetchCalls++;
    if (!networkAvailable) throw new Error("network down");
    if (url === DEEPINFRA_OPENAI_MODELS_URL) return jsonResponse(OPENAI_FIXTURE);
    if (url === DEEPINFRA_CATALOG_URL) return jsonResponse(CATALOG_FIXTURE);
    throw new Error(`unexpected URL: ${url}`);
  });

  await deepInfraPlugin(pi, { fetchImpl });
  assert.equal(fetchCalls, 2);
  const config = registrations[0].config;
  assert.deepEqual(config.models, []);

  const signal = new AbortController().signal;
  const offline = fakeRefreshContext({ signal, allowNetwork: false, stored: { models: [STORED_MODEL] } });
  const offlineModels = await config.refreshModels(offline.context);
  assert.equal(fetchCalls, 2);
  assert.deepEqual(
    offlineModels.map((entry: any) => entry.id),
    ["test/stored-chat"],
  );
  assert.equal(offline.publications.length, 0);

  networkAvailable = true;
  const liveContext = fakeRefreshContext({
    signal,
    allowNetwork: true,
    stored: { models: [STORED_MODEL] },
    baseUrl: DEEPINFRA_BASE_URL,
  });
  const live = await config.refreshModels(liveContext.context);
  assert.equal(fetchCalls, 4);
  assert.deepEqual(
    live.map((entry: any) => entry.id).sort(),
    ["test/catalog-enriched", "test/model-a", "test/vision-small-output"],
  );
  assert.equal(live.some((entry: any) => entry.id === "test/stored-chat"), false);
  assert.equal(liveContext.publications.length, 1);
  assert.ok(
    liveContext.publications[0].persist.models.some((entry: any) => entry.id === "test/model-a"),
  );
  assert.equal(typeof liveContext.publications[0].persist.checkedAt, "number");

  networkAvailable = false;
  const failedContext = fakeRefreshContext({ signal, allowNetwork: true, stored: { models: [STORED_MODEL] } });
  const afterFailure = await config.refreshModels(failedContext.context);
  assert.equal(fetchCalls, 6);
  assert.deepEqual(
    afterFailure.map((entry: any) => entry.id).sort(),
    ["test/catalog-enriched", "test/model-a", "test/vision-small-output"],
  );
  assert.equal(failedContext.publications.length, 0);
});

test("refreshModels retries persistence after a failed network publish", async () => {
  let networkAvailable = false;
  const fetchImpl = publicFetch((url) => {
    if (!networkAvailable) throw new Error("network down");
    if (url === DEEPINFRA_OPENAI_MODELS_URL) return jsonResponse(OPENAI_FIXTURE);
    if (url === DEEPINFRA_CATALOG_URL) return jsonResponse(CATALOG_FIXTURE);
    throw new Error(`unexpected URL: ${url}`);
  });

  const { pi, registrations } = fakePi();
  await deepInfraPlugin(pi, { fetchImpl });
  const config = registrations[0].config;
  assert.deepEqual(config.models, []);

  networkAvailable = true;
  const signal = new AbortController().signal;
  const failedPublish = await config.refreshModels({
    signal,
    allowNetwork: true,
    stored: undefined,
    baseUrl: DEEPINFRA_BASE_URL,
    publish: async () => {
      throw new Error("disk full");
    },
  });
  assert.deepEqual(
    failedPublish.map((entry: any) => entry.id).sort(),
    ["test/catalog-enriched", "test/model-a", "test/vision-small-output"],
  );

  const offlineRetry = fakeRefreshContext({ signal, allowNetwork: false });
  const retried = await config.refreshModels(offlineRetry.context);
  assert.deepEqual(
    retried.map((entry: any) => entry.id).sort(),
    ["test/catalog-enriched", "test/model-a", "test/vision-small-output"],
  );
  assert.equal(offlineRetry.publications.length, 1);
  assert.deepEqual(
    offlineRetry.publications[0].persist.models.map((entry: any) => entry.id).sort(),
    ["test/catalog-enriched", "test/model-a", "test/vision-small-output"],
  );

  const rejectedPublish = await config.refreshModels({
    signal,
    allowNetwork: true,
    stored: undefined,
    baseUrl: DEEPINFRA_BASE_URL,
    publish: async () => false,
  });
  assert.equal(rejectedPublish.length, 3);
  const offlineRetryAfterRejectedPublish = fakeRefreshContext({ signal, allowNetwork: false });
  await config.refreshModels(offlineRetryAfterRejectedPublish.context);
  assert.equal(offlineRetryAfterRejectedPublish.publications.length, 1);
});

test("mapDeepInfraModels keeps a successful empty or filtered OpenAI list instead of using catalog fallback", () => {
  const catalog = [
    {
      model_name: "test/catalog-only",
      type: "text-generation",
      tags: ["tools"],
      max_tokens: 32_768,
    },
  ];

  assert.deepEqual(mapDeepInfraModels({ data: [] }, catalog), []);
  assert.deepEqual(
    mapDeepInfraModels(
      {
        data: [
          {
            id: "test/filtered-embedding",
            metadata: { tags: ["embed"] },
          },
        ],
      },
      catalog,
    ),
    [],
  );

  // Only an unavailable OpenAI response falls back to the public catalog.
  assert.deepEqual(
    mapDeepInfraModels(undefined, catalog).map((entry) => entry.id),
    ["test/catalog-only"],
  );
});

test("mapDeepInfraModels rejects fractional integer metadata below one", () => {
  const [entry] = mapDeepInfraModels({
    data: [
      {
        id: "test/fractional-metadata",
        metadata: {
          context_length: 0.5,
          max_tokens: 0.9,
          tags: ["chat"],
        },
      },
    ],
  });

  assert.equal(entry.contextWindow, 128_000);
  assert.equal(entry.maxTokens, MAX_OUTPUT_TOKENS);
});

test("non-reasoning tags override reasoning_effort across model and catalog metadata", () => {
  const models = mapDeepInfraModels(
    {
      data: [
        {
          id: "test/non-reasoning-openai",
          metadata: { tags: ["chat", "reasoning_effort", "non-reasoning"] },
        },
        {
          id: "test/non-reasoning-catalog",
          metadata: { tags: ["chat", "reasoning_effort"] },
        },
        {
          id: "test/reasoning-effort",
          metadata: { tags: ["chat", "reasoning_effort"] },
        },
      ],
    },
    [
      {
        model_name: "test/non-reasoning-catalog",
        type: "text-generation",
        tags: ["non-reasoning", "reasoning"],
      },
    ],
  );
  const byId = new Map(models.map((entry) => [entry.id, entry]));

  assert.equal(byId.get("test/non-reasoning-openai")!.reasoning, false);
  assert.equal(byId.get("test/non-reasoning-catalog")!.reasoning, false);
  assert.equal(byId.get("test/reasoning-effort")!.reasoning, true);
});

test("refreshDeepInfraModels keeps last known models when aborted mid-flight", async () => {
  const controller = new AbortController();
  let fetchCalls = 0;
  const fetchImpl = ((_input: string | URL | Request, init?: RequestInit) => {
    fetchCalls++;
    if (fetchCalls === 2) controller.abort();
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
        once: true,
      });
    });
  }) as typeof fetch;

  const models = await refreshDeepInfraModels({
    signal: controller.signal,
    fetchImpl,
    storedModels: [STORED_MODEL],
  });

  assert.equal(fetchCalls, 2);
  assert.deepEqual(
    models.map((entry) => entry.id),
    ["test/stored-chat"],
  );
});

test("refreshDeepInfraModels handles malformed JSON and non-JSON HTTP 200 bodies", async () => {
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === DEEPINFRA_OPENAI_MODELS_URL) {
      return new Response("{not valid json", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === DEEPINFRA_CATALOG_URL) {
      return new Response("<html>not json</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }
    throw new Error(`unexpected URL: ${url}`);
  }) as typeof fetch;

  const models = await refreshDeepInfraModels({ fetchImpl, storedModels: [STORED_MODEL] });
  assert.deepEqual(
    models.map((entry) => entry.id),
    ["test/stored-chat"],
  );

  const empty = await refreshDeepInfraModels({ fetchImpl });
  assert.deepEqual(empty, []);

  // Valid JSON with the wrong shape is still a failed fetch, not an empty live catalog.
  const wrongShapeFetch = publicFetch(() => jsonResponse({ error: "rate limited" }));
  const wrongShape = await refreshDeepInfraModels({ fetchImpl: wrongShapeFetch, storedModels: [STORED_MODEL] });
  assert.deepEqual(
    wrongShape.map((entry) => entry.id),
    ["test/stored-chat"],
  );

  // A malformed OpenAI body is unavailable, so a valid catalog can still supply models.
  const catalogOnlyFetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === DEEPINFRA_OPENAI_MODELS_URL) {
      return new Response("{not valid json", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === DEEPINFRA_CATALOG_URL) {
      return jsonResponse([
        {
          model_name: "test/from-catalog",
          type: "text-generation",
          tags: ["tools"],
          max_tokens: 65_536,
        },
      ]);
    }
    throw new Error(`unexpected URL: ${url}`);
  }) as typeof fetch;

  const catalogModels = await refreshDeepInfraModels({ fetchImpl: catalogOnlyFetch });
  assert.deepEqual(
    catalogModels.map((entry) => entry.id),
    ["test/from-catalog"],
  );
});

test("refreshDeepInfraModels treats wrong-shape list payloads as failures and keeps stored models", async () => {
  const malformedPayloads: unknown[] = [
    { data: [{}] },
    { data: [{ foo: 1 }] },
    [1],
    { data: [{ id: 123 }] },
    { data: [{ id: "test/valid-entry" }, {}] },
    { data: "not-an-array" },
  ];

  for (const payload of malformedPayloads) {
    const fetchImpl = publicFetch((url) => {
      if (url === DEEPINFRA_OPENAI_MODELS_URL) return jsonResponse(payload);
      return jsonResponse(payload, 503);
    });
    const models = await refreshDeepInfraModels({ fetchImpl, storedModels: [STORED_MODEL] });
    assert.deepEqual(
      models.map((entry) => entry.id),
      ["test/stored-chat"],
      JSON.stringify(payload),
    );
  }

  // A malformed catalog response is ignored for enrichment without invalidating a valid OpenAI list.
  const validOpenAIWithBadCatalog = publicFetch((url) => {
    if (url === DEEPINFRA_OPENAI_MODELS_URL) return jsonResponse(OPENAI_FIXTURE);
    return jsonResponse({ data: [{ foo: 1 }] });
  });
  const validModels = await refreshDeepInfraModels({
    fetchImpl: validOpenAIWithBadCatalog,
    storedModels: [STORED_MODEL],
  });
  assert.deepEqual(
    validModels.map((entry) => entry.id).sort(),
    [
      "test/catalog-enriched",
      "test/deprecated-chat",
      "test/model-a",
      "test/replaced-chat",
      "test/vision-small-output",
    ],
  );

  // Explicit empty list is a valid live response and replaces stored cache.
  const emptyLive = publicFetch((url) => {
    if (url === DEEPINFRA_OPENAI_MODELS_URL) return jsonResponse({ object: "list", data: [] });
    return jsonResponse({ error: "down" }, 503);
  });
  const published: any[] = [];
  const empty = await refreshDeepInfraModels({
    fetchImpl: emptyLive,
    storedModels: [STORED_MODEL],
    onNetworkModels: (models) => {
      published.push(models);
    },
  });
  assert.deepEqual(empty, []);
  assert.deepEqual(published, [[]]);
});

test("refreshDeepInfraModels aborts hung requests after configured timeout", async () => {
  let fetchCalls = 0;
  let aborts = 0;
  const fetchImpl = ((_input: string | URL | Request, init?: RequestInit) => {
    fetchCalls++;
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      const rejectAborted = () => {
        aborts++;
        reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      };
      if (signal?.aborted) {
        rejectAborted();
        return;
      }
      signal?.addEventListener("abort", rejectAborted, { once: true });
    });
  }) as typeof fetch;

  const started = Date.now();
  const models = await refreshDeepInfraModels({ fetchImpl, storedModels: [STORED_MODEL], timeoutMs: 20 });
  assert.equal(fetchCalls, 2);
  assert.equal(aborts, 2);
  assert.equal(Date.now() - started < 1000, true);
  assert.deepEqual(
    models.map((entry) => entry.id),
    ["test/stored-chat"],
  );
});

test("plugin startup discovery honors configured timeout and registers an empty catalog", async () => {
  let fetchCalls = 0;
  let aborts = 0;
  const fetchImpl = ((_input: string | URL | Request, init?: RequestInit) => {
    fetchCalls++;
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      const rejectAborted = () => {
        aborts++;
        reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      };
      if (signal?.aborted) {
        rejectAborted();
        return;
      }
      signal?.addEventListener("abort", rejectAborted, { once: true });
    });
  }) as typeof fetch;

  const { pi, registrations } = fakePi();
  const started = Date.now();
  await deepInfraPlugin(pi, { fetchImpl, timeoutMs: 20 });
  assert.equal(fetchCalls, 2);
  assert.equal(aborts, 2);
  assert.equal(Date.now() - started < 1000, true);
  assert.deepEqual(registrations[0].config.models, []);
});

test("restoreStoredDeepInfraModels skips malformed entries and duplicate IDs", () => {
  const valid = {
    type: "chat",
    id: "test/valid-stored",
    name: "first valid entry",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0 },
    contextWindow: 32_768,
    maxTokens: 4_096,
  };
  const restored = restoreStoredDeepInfraModels([
    valid,
    { ...valid, name: "duplicate id entry" },
    { ...valid, id: "test/missing-cost", cost: undefined },
    { ...valid, id: "test/non-object-cost", cost: "bad" },
    { ...valid, id: "test/fractional-context", contextWindow: 0.5 },
    { ...valid, id: "test/negative-context", contextWindow: -1 },
    { ...valid, id: "test/non-chat", type: "embedding" },
    null,
    "not an object",
  ]);

  assert.equal(restored.length, 1);
  assert.equal(restored[0].id, "test/valid-stored");
  assert.equal(restored[0].name, "first valid entry");
  assert.equal(restored[0].contextWindow, 32_768);
  assert.equal(restored[0].maxTokens, 4_096);
});
