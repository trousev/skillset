# DeepInfra

Registers DeepInfra as a Pi model provider using the OpenAI-compatible endpoint at `https://api.deepinfra.com/v1/openai`.

## Install and enable

Install the skillset package, then enable the plugin from inside Pi:

```bash
pi install git:github.com/trousev/skillset
```

```text
/skillset enable deepinfra
```

Reload or start a new session after enabling it. The provider appears as **DeepInfra** in model selection.

## Authentication

Use either method:

- Set `DEEPINFRA_API_KEY` in the environment before starting Pi.
- Run `/login deepinfra` and paste a DeepInfra API key. Pi stores it in the agent auth store.

The public model catalog used for discovery does not require authentication; requests to chat models use the selected API key.

## Models

List available models with:

```bash
pi --list-models
```

Or pick one interactively with `/model` and search for `deepinfra`.

## Dynamic catalog and offline cache

The plugin has no hardcoded or bundled model catalog. When Pi loads the plugin, it discovers models dynamically from:

- `https://api.deepinfra.com/v1/openai/models` for model metadata, IDs, context windows, and pricing.
- `https://api.deepinfra.com/models/list` for deprecation/replacement status and additional tags such as tools, reasoning, and multimodal input.

Only current chat/text-generation models are kept; deprecated, replaced, embedding, image, video, audio, and other non-chat models are filtered out. Pricing is converted to USD per million tokens, and `maxTokens` is capped to a sensible output limit instead of copying a context-sized `max_tokens` value.

Discovery runs before provider registration so the live catalog is available at startup and to `pi --list-models`. Later refreshes use Pi's `refreshModels` hook with cancellation, timeout, and `context.allowNetwork` handling, and successful live catalogs are persisted through Pi's model store.

The last successful live catalog is restored on offline startup and kept when a later fetch fails, times out, or is aborted. In Pi offline mode or when DeepInfra is unreachable, the provider still registers; it uses the cached live catalog if one exists, or an empty model list if there is no cache yet. There is no built-in fallback catalog. No API keys or secrets are logged.
