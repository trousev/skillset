import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const DEEPINFRA_PROVIDER_ID = "deepinfra";
export const DEEPINFRA_BASE_URL = "https://api.deepinfra.com/v1/openai";
export const DEEPINFRA_OPENAI_MODELS_URL = `${DEEPINFRA_BASE_URL}/models`;
export const DEEPINFRA_CATALOG_URL = "https://api.deepinfra.com/models/list";

export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const MAX_OUTPUT_TOKENS = 16_384;
const MAX_CONTEXT_WINDOW = 10_000_000;
const FETCH_TIMEOUT_MS = 15_000;

export interface DeepInfraChatModel {
  type: "chat";
  id: string;
  name: string;
  reasoning: boolean;
  input: ("text" | "image")[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
}

type JsonObject = Record<string, unknown>;

function cloneModels(models: readonly DeepInfraChatModel[]): DeepInfraChatModel[] {
  return models.map((entry) => ({
    ...entry,
    input: [...entry.input],
    cost: { ...entry.cost },
  }));
}

function asObject(value: unknown): JsonObject | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonNegativeNumber(value: unknown): number | undefined {
  const number = finiteNumber(value);
  return number !== undefined && number >= 0 ? number : undefined;
}

function positiveInteger(value: unknown): number | undefined {
  const number = finiteNumber(value);
  if (number === undefined) return undefined;
  const floored = Math.floor(number);
  return floored >= 1 ? floored : undefined;
}

function stringArray(value: unknown): string[] {
  return asArray(value).filter((item): item is string => typeof item === "string" && item.length > 0);
}

function metadataTags(entry: JsonObject | undefined): string[] {
  return stringArray(asObject(entry?.metadata)?.tags);
}

function catalogTags(entry: JsonObject | undefined): string[] {
  return stringArray(entry?.tags);
}

function roundCost(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function centsPerTokenToUsdPerMillion(value: unknown): number | undefined {
  const number = nonNegativeNumber(value);
  return number === undefined ? undefined : roundCost(number * 10_000);
}

function costFromMetadata(metadata: JsonObject | undefined, catalog: JsonObject | undefined) {
  const openaiPricing = asObject(metadata?.pricing);
  const catalogPricing = asObject(catalog?.pricing);

  const input =
    nonNegativeNumber(openaiPricing?.input_tokens) ??
    centsPerTokenToUsdPerMillion(catalogPricing?.cents_per_input_token) ??
    0;
  const output =
    nonNegativeNumber(openaiPricing?.output_tokens) ??
    centsPerTokenToUsdPerMillion(catalogPricing?.cents_per_output_token) ??
    0;

  const cacheReadDirect =
    nonNegativeNumber(openaiPricing?.cache_read_tokens) ??
    centsPerTokenToUsdPerMillion(catalogPricing?.cents_per_input_token_cached);
  const cachedRatio = nonNegativeNumber(catalogPricing?.rate_per_input_token_cached);
  const cacheRead =
    cacheReadDirect ?? (cachedRatio !== undefined && input > 0 ? roundCost(cachedRatio * input) : 0);

  const cacheWriteDirect =
    nonNegativeNumber(openaiPricing?.cache_write_tokens) ??
    centsPerTokenToUsdPerMillion(catalogPricing?.cents_per_input_token_cache_write);
  const cacheWriteRatio = nonNegativeNumber(catalogPricing?.rate_per_input_token_cache_write);
  const cacheWrite =
    cacheWriteDirect ?? (cacheWriteRatio !== undefined && input > 0 ? roundCost(cacheWriteRatio * input) : 0);

  return {
    input: roundCost(input),
    output: roundCost(output),
    cacheRead: roundCost(cacheRead),
    cacheWrite: roundCost(cacheWrite),
  };
}

function normalizeContextWindow(value: unknown): number | undefined {
  const number = positiveInteger(value);
  if (number === undefined) return undefined;
  return Math.min(Math.max(number, 1024), MAX_CONTEXT_WINDOW);
}

function computeMaxTokens(reported: unknown, contextWindow: number): number {
  const candidate = positiveInteger(reported);
  const reportedOutputCap = candidate !== undefined && candidate < contextWindow ? candidate : undefined;
  const limit =
    reportedOutputCap === undefined ? MAX_OUTPUT_TOKENS : Math.min(MAX_OUTPUT_TOKENS, reportedOutputCap);
  return Math.max(1, Math.min(contextWindow, limit));
}

export function isDeepInfraChatCatalogEntry(entry: JsonObject): boolean {
  const type = entry.type ?? entry.reported_type;
  return type === "text-generation" || type === "chat";
}

export function isDeepInfraDeprecatedModel(entry: JsonObject | undefined): boolean {
  if (!entry) return false;
  if (entry.deprecated) return true;
  const replacedBy = entry.replaced_by;
  return typeof replacedBy === "string" ? replacedBy.trim().length > 0 : Boolean(replacedBy);
}

function isChatOpenAIEntry(entry: JsonObject, catalogEntry: JsonObject | undefined): boolean {
  const tags = new Set(metadataTags(entry));
  if (tags.has("deprecated")) return false;
  if (catalogEntry) {
    if (!isDeepInfraChatCatalogEntry(catalogEntry)) return false;
    if (isDeepInfraDeprecatedModel(catalogEntry)) return false;
  }
  if (tags.size > 0) return tags.has("chat");
  return catalogEntry ? isDeepInfraChatCatalogEntry(catalogEntry) : false;
}

function buildChatModel(
  id: string,
  openAIEntry: JsonObject | undefined,
  catalogEntry: JsonObject | undefined,
): DeepInfraChatModel {
  const metadata = asObject(openAIEntry?.metadata);
  const tags = new Set([...metadataTags(openAIEntry), ...catalogTags(catalogEntry)]);
  const contextWindow =
    normalizeContextWindow(metadata?.context_length) ??
    normalizeContextWindow(catalogEntry?.max_tokens) ??
    DEFAULT_CONTEXT_WINDOW;
  const maxTokens = computeMaxTokens(metadata?.max_tokens, contextWindow);
  // An explicit non-reasoning tag takes precedence over reasoning/reasoning_effort.
  const reasoning = !tags.has("non-reasoning") && (tags.has("reasoning") || tags.has("reasoning_effort"));
  const imageInput = tags.has("vision") || tags.has("vlm") || tags.has("multimodal");

  return {
    type: "chat",
    id,
    name: id,
    reasoning,
    input: imageInput ? ["text", "image"] : ["text"],
    cost: costFromMetadata(metadata, catalogEntry),
    contextWindow,
    maxTokens,
  };
}

type ListIdField = "id" | "model_name";

function listResponseEntries(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value;
  const object = asObject(value);
  return object !== undefined && Array.isArray(object.data) ? object.data : undefined;
}

function entriesFromListResponse(value: unknown): JsonObject[] {
  return (listResponseEntries(value) ?? [])
    .map(asObject)
    .filter((entry): entry is JsonObject => entry !== undefined);
}

function isAvailableListResponse(value: unknown, idField: ListIdField): boolean {
  const rawEntries = listResponseEntries(value);
  if (rawEntries === undefined) return false;
  return rawEntries.every((rawEntry) => {
    const entry = asObject(rawEntry);
    const id = entry?.[idField];
    return typeof id === "string" && id.trim().length > 0;
  });
}

function buildCatalogIndex(value: unknown): Map<string, JsonObject> {
  const index = new Map<string, JsonObject>();
  if (!isAvailableListResponse(value, "model_name")) return index;
  for (const entry of entriesFromListResponse(value)) {
    const id = typeof entry.model_name === "string" ? entry.model_name.trim() : "";
    if (id && !index.has(id)) index.set(id, entry);
  }
  return index;
}

/**
 * Map DeepInfra's OpenAI-compatible model list and optional website catalog into Pi models.
 * Chat-only entries are kept; deprecated and replaced models are excluded.
 */
export function mapDeepInfraModels(openAIResponse?: unknown, catalogResponse?: unknown): DeepInfraChatModel[] {
  const catalog = buildCatalogIndex(catalogResponse);
  const mapped = new Map<string, DeepInfraChatModel>();
  const openAIListAvailable = isAvailableListResponse(openAIResponse, "id");

  for (const entry of entriesFromListResponse(openAIResponse)) {
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!id || mapped.has(id)) continue;
    const catalogEntry = catalog.get(id);
    if (!isChatOpenAIEntry(entry, catalogEntry)) continue;
    mapped.set(id, buildChatModel(id, entry, catalogEntry));
  }

  // Catalog fallback is only for a failed/unavailable OpenAI model list, never for
  // a successful response whose entries are empty or all filtered out.
  if (!openAIListAvailable && mapped.size === 0) {
    for (const [id, catalogEntry] of catalog) {
      if (!isDeepInfraChatCatalogEntry(catalogEntry)) continue;
      if (isDeepInfraDeprecatedModel(catalogEntry)) continue;
      mapped.set(id, buildChatModel(id, undefined, catalogEntry));
    }
  }

  return [...mapped.values()];
}

export function restoreStoredDeepInfraModels(value: unknown): DeepInfraChatModel[] {
  const restored = new Map<string, DeepInfraChatModel>();
  for (const rawEntry of asArray(value)) {
    const entry = asObject(rawEntry);
    if (!entry) continue;
    if (entry.type !== undefined && entry.type !== "chat") continue;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!id || restored.has(id)) continue;
    const cost = asObject(entry.cost);
    if (!cost) continue;
    const contextWindow = normalizeContextWindow(entry.contextWindow);
    if (contextWindow === undefined) continue;
    const inputs = stringArray(entry.input).filter(
      (item): item is "text" | "image" => item === "text" || item === "image",
    );
    restored.set(id, {
      type: "chat",
      id,
      name: typeof entry.name === "string" && entry.name.length > 0 ? entry.name : id,
      reasoning: entry.reasoning === true,
      input: inputs.length > 0 ? [...new Set(inputs)] : ["text"],
      cost: {
        input: roundCost(nonNegativeNumber(cost.input) ?? 0),
        output: roundCost(nonNegativeNumber(cost.output) ?? 0),
        cacheRead: roundCost(nonNegativeNumber(cost.cacheRead) ?? 0),
        cacheWrite: roundCost(nonNegativeNumber(cost.cacheWrite) ?? 0),
      },
      contextWindow,
      maxTokens: computeMaxTokens(entry.maxTokens, contextWindow),
    });
  }
  return [...restored.values()];
}

export interface RefreshDeepInfraModelsOptions {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  allowNetwork?: boolean;
  storedModels?: readonly unknown[];
  baseUrl?: string;
  timeoutMs?: number;
  onNetworkModels?: (models: DeepInfraChatModel[]) => void | Promise<void>;
}

export interface DeepInfraPluginOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}

function requestSignal(signal?: AbortSignal, timeoutMs = FETCH_TIMEOUT_MS): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function fetchJson(url: string, fetchImpl: typeof fetch, signal: AbortSignal): Promise<unknown | undefined> {
  try {
    const response = await fetchImpl(url, {
      headers: { accept: "application/json" },
      signal,
    });
    if (!response.ok) return undefined;
    return await response.json();
  } catch {
    // Network failures, timeouts, malformed bodies, and aborts are treated as unavailable.
    return undefined;
  }
}

interface DeepInfraLiveFetchResult {
  succeeded: boolean;
  models: DeepInfraChatModel[];
}

async function fetchLiveDeepInfraModels(options: {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
} = {}): Promise<DeepInfraLiveFetchResult> {
  const { signal } = options;
  if (signal?.aborted) return { succeeded: false, models: [] };

  const baseUrl = (options.baseUrl || DEEPINFRA_BASE_URL).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const request = requestSignal(signal, options.timeoutMs);
  const [openAIResponse, catalogResponse] = await Promise.all([
    fetchJson(`${baseUrl}/models`, fetchImpl, request),
    fetchJson(DEEPINFRA_CATALOG_URL, fetchImpl, request),
  ]);
  if (signal?.aborted) return { succeeded: false, models: [] };
  const openAIListAvailable = isAvailableListResponse(openAIResponse, "id");
  const catalogListAvailable = isAvailableListResponse(catalogResponse, "model_name");
  if (!openAIListAvailable && !catalogListAvailable) {
    return { succeeded: false, models: [] };
  }
  return { succeeded: true, models: mapDeepInfraModels(openAIResponse, catalogResponse) };
}

export async function refreshDeepInfraModels(
  options: RefreshDeepInfraModelsOptions = {},
): Promise<DeepInfraChatModel[]> {
  const stored = restoreStoredDeepInfraModels(options.storedModels);
  const { signal, allowNetwork = true } = options;
  if (!allowNetwork || signal?.aborted) return stored;

  const live = await fetchLiveDeepInfraModels({
    signal,
    fetchImpl: options.fetchImpl,
    baseUrl: options.baseUrl,
    timeoutMs: options.timeoutMs,
  });
  if (!live.succeeded || signal?.aborted) return stored;

  const models = cloneModels(live.models);
  if (options.onNetworkModels) {
    try {
      await options.onNetworkModels(cloneModels(models));
    } catch {
      // Persistence is best-effort; the live catalog still applies to this session.
    }
  }
  if (signal?.aborted) return stored;
  return models;
}

export default async function deepInfraPlugin(
  pi: ExtensionAPI,
  options: DeepInfraPluginOptions = {},
): Promise<void> {
  const offline = process.env.PI_OFFLINE !== undefined;
  let liveModels: DeepInfraChatModel[] | undefined;
  if (!offline) {
    const initial = await fetchLiveDeepInfraModels({
      signal: options.signal,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
    });
    if (initial.succeeded) liveModels = initial.models;
  }

  let pendingPersistModels: DeepInfraChatModel[] | undefined =
    liveModels !== undefined ? cloneModels(liveModels) : undefined;
  pi.registerProvider(DEEPINFRA_PROVIDER_ID, {
    name: "DeepInfra",
    baseUrl: DEEPINFRA_BASE_URL,
    apiKey: "$DEEPINFRA_API_KEY",
    api: "openai-completions",
    models: cloneModels(liveModels ?? []),
    async refreshModels(context) {
      const storedModels = restoreStoredDeepInfraModels(context.stored?.models);
      if (context.signal?.aborted) return cloneModels(liveModels ?? storedModels);

      if (!context.allowNetwork) {
        if (liveModels !== undefined) {
          const toPersist = pendingPersistModels;
          if (toPersist !== undefined) {
            try {
              const published = await context.publish({
                persist: {
                  models: cloneModels(toPersist),
                  checkedAt: Date.now(),
                },
              });
              if (published !== false && pendingPersistModels === toPersist) {
                pendingPersistModels = undefined;
              }
            } catch {
              // Persistence is best-effort; the live catalog still applies to this session.
            }
          }
          return cloneModels(liveModels);
        }
        return storedModels;
      }

      return refreshDeepInfraModels({
        signal: context.signal,
        allowNetwork: context.allowNetwork,
        baseUrl: context.baseUrl,
        fetchImpl: options.fetchImpl,
        timeoutMs: options.timeoutMs,
        storedModels: liveModels ?? storedModels,
        onNetworkModels: async (models) => {
          const fetched = cloneModels(models);
          let persisted = false;
          try {
            const published = await context.publish({
              persist: {
                models: fetched,
                checkedAt: Date.now(),
              },
            });
            persisted = published !== false;
          } finally {
            if (!context.signal.aborted) {
              liveModels = fetched;
              pendingPersistModels = persisted ? undefined : fetched;
            }
          }
        },
      });
    },
  });
}
