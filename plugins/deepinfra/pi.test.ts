import assert from "node:assert/strict";
import test from "node:test";
import deepInfraPlugin, {
  DEEPINFRA_BASE_URL,
  DEEPINFRA_CATALOG_URL,
  DEEPINFRA_OPENAI_MODELS_URL,
  DEEPINFRA_PROVIDER_ID,
  MAX_OUTPUT_TOKENS,
  STATIC_DEEPINFRA_MODELS,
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

const OPENAI_FIXTURE = {
  object: "list",
  data: [
    {
      id: "deepseek-ai/DeepSeek-V4-Pro",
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
    model_name: "deepseek-ai/DeepSeek-V4-Pro",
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

test("plugin registers the deepinfra provider with the expected endpoint and static catalog", () => {
  const { pi, registrations } = fakePi();
  deepInfraPlugin(pi);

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

  assert.ok(Array.isArray(config.models));
  assert.ok(config.models.length >= 10 && config.models.length <= 20);
  assert.equal(config.models.length, STATIC_DEEPINFRA_MODELS.length);
  assert.ok(config.models.some((entry: any) => entry.id === "deepseek-ai/DeepSeek-V4-Pro"));
  assert.ok(config.models.some((entry: any) => entry.id === "anthropic/claude-sonnet-5-5"));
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
});

test("mapDeepInfraModels maps chat metadata, filters non-chat and deprecated models, and enriches from catalog", () => {
  const models = mapDeepInfraModels(OPENAI_FIXTURE, CATALOG_FIXTURE);
  const byId = new Map(models.map((entry) => [entry.id, entry]));

  assert.deepEqual(
    [...byId.keys()].sort(),
    ["deepseek-ai/DeepSeek-V4-Pro", "test/catalog-enriched", "test/vision-small-output"],
  );

  const deepseek = byId.get("deepseek-ai/DeepSeek-V4-Pro")!;
  assert.equal(deepseek.contextWindow, 1_048_576);
  assert.equal(deepseek.maxTokens, MAX_OUTPUT_TOKENS);
  assert.equal(deepseek.maxTokens < deepseek.contextWindow, true);
  assert.equal(deepseek.reasoning, true);
  assert.deepEqual(deepseek.input, ["text"]);
  assert.deepEqual(deepseek.cost, { input: 1.3, output: 2.6, cacheRead: 0.1, cacheWrite: 0 });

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

test("mapDeepInfraModels can fall back to the public catalog and converts list pricing", () => {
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
    ["deepseek-ai/DeepSeek-V4-Pro", "test/catalog-enriched", "test/vision-small-output"],
  );
});

test("refreshDeepInfraModels keeps static fallback on failures, partial failures, and aborts", async () => {
  const staticIds = STATIC_DEEPINFRA_MODELS.map((entry) => entry.id);
  let fetchCalls = 0;
  const failingFetch = (async () => {
    fetchCalls++;
    throw new Error("network down");
  }) as typeof fetch;

  const failed = await refreshDeepInfraModels({ fetchImpl: failingFetch });
  assert.equal(fetchCalls, 2);
  assert.deepEqual(
    failed.map((entry) => entry.id),
    staticIds,
  );

  // A non-OK response is a failure for that endpoint, but the other endpoint can still supply models.
  const partialFetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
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
  }) as typeof fetch;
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
    fetchImpl: (async () => {
      abortedFetchCalls++;
      throw new Error("should not fetch after abort");
    }) as typeof fetch,
  });
  assert.equal(abortedFetchCalls, 0);
  assert.deepEqual(
    aborted.map((entry) => entry.id),
    staticIds,
  );
});

test("refreshModels restores stored models offline and persists live catalog updates", async (t) => {
  const { pi, registrations } = fakePi();
  deepInfraPlugin(pi);
  const config = registrations[0].config;

  const storedModel = {
    type: "chat",
    id: "test/stored-chat",
    name: "test/stored-chat",
    reasoning: false,
    input: ["text"],
    cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_768,
    maxTokens: 4_096,
  };
  const previousFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = previousFetch;
  });
  let fetchCalls = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    fetchCalls++;
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === DEEPINFRA_OPENAI_MODELS_URL) return jsonResponse(OPENAI_FIXTURE);
    if (url === DEEPINFRA_CATALOG_URL) return jsonResponse(CATALOG_FIXTURE);
    throw new Error(`unexpected URL: ${url}`);
  }) as typeof fetch;

  const persisted: any[] = [];
  const publish = async (publication: any) => {
    persisted.push(publication);
    return true;
  };
  const signal = new AbortController().signal;

  const offline = await config.refreshModels({
    signal,
    allowNetwork: false,
    stored: { models: [storedModel] },
    publish,
  });
  assert.equal(fetchCalls, 0);
  assert.deepEqual(
    offline.map((entry: any) => entry.id),
    ["test/stored-chat"],
  );
  assert.equal(persisted.length, 0);

  const live = await config.refreshModels({
    signal,
    allowNetwork: true,
    stored: { models: [storedModel] },
    baseUrl: DEEPINFRA_BASE_URL,
    publish,
  });
  assert.equal(fetchCalls, 2);
  assert.ok(live.some((entry: any) => entry.id === "deepseek-ai/DeepSeek-V4-Pro"));
  assert.equal(live.some((entry: any) => entry.id === "test/stored-chat"), false);
  assert.equal(persisted.length, 1);
  assert.ok(persisted[0].persist.models.some((entry: any) => entry.id === "deepseek-ai/DeepSeek-V4-Pro"));
  assert.equal(typeof persisted[0].persist.checkedAt, "number");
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
  const storedModel = {
    type: "chat",
    id: "test/stored-chat",
    name: "test/stored-chat",
    reasoning: false,
    input: ["text"],
    cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_768,
    maxTokens: 4_096,
  };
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
    storedModels: [storedModel],
  });

  assert.equal(fetchCalls, 2);
  assert.deepEqual(
    models.map((entry) => entry.id),
    ["test/stored-chat"],
  );
});

test("refreshDeepInfraModels handles malformed JSON and non-JSON HTTP 200 bodies", async () => {
  const storedModel = {
    type: "chat",
    id: "test/stored-chat",
    name: "test/stored-chat",
    reasoning: false,
    input: ["text"],
    cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_768,
    maxTokens: 4_096,
  };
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

  const models = await refreshDeepInfraModels({ fetchImpl, storedModels: [storedModel] });
  assert.deepEqual(
    models.map((entry) => entry.id),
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

  const fallback = await refreshDeepInfraModels({ fetchImpl: catalogOnlyFetch });
  assert.deepEqual(
    fallback.map((entry) => entry.id),
    ["test/from-catalog"],
  );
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
