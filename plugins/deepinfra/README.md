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

Or pick one interactively with `/model` and search for `deepinfra` or a model ID such as `deepseek-ai/DeepSeek-V4-Pro`.

## Dynamic catalog and fallback

The plugin ships with a small offline fallback catalog of popular DeepInfra chat models. During model refresh it fetches:

- `https://api.deepinfra.com/v1/openai/models` for model metadata, IDs, context windows, and pricing.
- `https://api.deepinfra.com/models/list` for deprecation/replacement status and additional tags such as tools, reasoning, and multimodal input.

Only current chat/text-generation models are kept; deprecated, replaced, embedding, image, video, audio, and other non-chat models are filtered out. Pricing is converted to USD per million tokens, and `maxTokens` is capped to a sensible output limit instead of copying a context-sized `max_tokens` value.

The last successful live catalog is cached by Pi, so restarts and offline startup use it without an immediate network request. If a fetch fails, times out, or is aborted, the last cached catalog is kept; before any successful refresh, the static fallback models remain available. No API keys or secrets are logged.
