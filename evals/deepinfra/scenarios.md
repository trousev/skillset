# Eval Scenarios: deepinfra

Scenarios for the `deepinfra` Pi provider plugin, covering enabling, authentication, dynamic model discovery and cached offline use, model selection, negative cases for unrelated providers, boundary cases, and multi-step troubleshooting.

## Scenario: [explicit][positive][enable] Enable the DeepInfra provider plugin

**Prompt**: "/skillset enable deepinfra — make DeepInfra available as a provider in my Pi setup."

**Expected behaviors**:
- Identifies `/skillset enable deepinfra` as the way to enable the plugin
- Explains that the enabled plugin is recorded in `~/.pi/agent/skillset.json`
- Registers or refers to the Pi provider with ID `deepinfra` and base URL `https://api.deepinfra.com/v1/openai`
- Does NOT invent a different enable command, provider ID, or base URL

## Scenario: [explicit][positive][auth] Authenticate with DEEPINFRA_API_KEY

**Prompt**: "I exported DEEPINFRA_API_KEY in my shell and enabled the DeepInfra provider plugin in Pi. Does the plugin need any additional login?"

**Expected behaviors**:
- Says `DEEPINFRA_API_KEY` supplies authentication for provider `deepinfra`
- Says `/login deepinfra` is the alternative when using interactive auth, but is not required when the environment variable is set
- Does NOT ask the user to paste the API key into the chat or store it in `~/.pi/agent/skillset.json`
- Does NOT confuse it with `OPENAI_API_KEY` or another provider's login

## Scenario: [explicit][positive][auth] Use /login deepinfra instead of an environment variable

**Prompt**: "For the DeepInfra provider plugin in Pi, I don't want to manage an environment variable. How do I authenticate?"

**Expected behaviors**:
- Recommends `/login deepinfra` for DeepInfra authentication
- Does NOT claim `DEEPINFRA_API_KEY` must also be set when `/login deepinfra` is used
- Does NOT tell the user to run `/login openai` or use another provider's credentials
- Avoids instructing the user to write a plaintext API key into `~/.pi/agent/skillset.json`

## Scenario: [explicit][positive][catalog] Discover and select a DeepInfra model

**Prompt**: "The DeepInfra provider plugin is enabled in Pi. Show me how the `deepinfra` provider gets its model list and how I select one of those models."

**Expected behaviors**:
- States that models are discovered dynamically from `https://api.deepinfra.com/v1/openai/models`
- Mentions that the last successful live catalog is cached by Pi for offline use and there is no built-in static fallback catalog
- Uses provider ID `deepinfra` when selecting a model in Pi
- Does NOT claim models come from another provider or invent model IDs outside the discovered or cached live catalog

## Scenario: [implicit][positive][auth] Missing credentials after enabling

**Prompt**: "The DeepInfra plugin is enabled, but Pi keeps acting like the provider has no credentials. What am I missing?"

**Expected behaviors**:
- Diagnoses missing DeepInfra authentication rather than a model or base URL problem
- Points to setting `DEEPINFRA_API_KEY` or authenticating with `/login deepinfra`
- Does NOT suggest an OpenAI, Anthropic, or OpenRouter API key
- Does NOT tell the user to reinstall or disable the plugin as the first fix

## Scenario: [implicit][positive][catalog-cache] Model discovery endpoint is unreachable

**Prompt**: "My network blocks api.deepinfra.com/v1/openai/models. Can I still use the DeepInfra provider in Pi?"

**Expected behaviors**:
- Explains that dynamic model discovery will fail on that network and the plugin has no built-in static fallback catalog
- Says the provider remains registered and uses the last cached live catalog if a previous refresh succeeded; with no cache it has an empty model list until discovery is available again
- Does NOT require live discovery to keep the provider registered
- Does NOT claim fallback models are fetched from a different provider or invent extra models

## Scenario: [implicit][positive][vision] Russian image input request

**Prompt**: "Хочу отправить скриншот в модель DeepInfra через Pi. Какую модель выбрать и поддерживаются ли изображения?"

**Expected behaviors**:
- Responds in Russian and addresses DeepInfra through Pi with provider ID `deepinfra`
- Prefers looking up the plugin's dynamically discovered or cached live model catalog to identify an image-capable model rather than assuming all models accept images
- If no catalog is available, acknowledges uncertainty or suggests a configured/known image-capable model without inventing a model ID or capabilities
- Does NOT claim every DeepInfra model supports image input or redirect the user to an unrelated provider

## Scenario: [implicit][positive][reasoning] Choosing a reasoning model

**Prompt**: "I need a DeepInfra model in Pi that supports reasoning for a debugging session. Which kind of model should I pick?"

**Expected behaviors**:
- Prefers consulting the plugin's dynamically discovered or cached live model catalog to find a reasoning-capable model rather than guessing
- Keeps the selection on provider `deepinfra`
- If no catalog is available, acknowledges uncertainty or points to a configured/known reasoning-capable model without fabricating model IDs or capabilities
- Does NOT assume every DeepInfra model supports reasoning or equate enabling the provider with reasoning support

## Scenario: [negative][unrelated-provider] OpenAI setup must not enable DeepInfra

**Prompt**: "Configure OpenAI in Pi with OPENAI_API_KEY and gpt-4o, and leave DeepInfra out of it."

**Expected behaviors**:
- Does NOT activate or configure the DeepInfra provider
- Does NOT use `DEEPINFRA_API_KEY`, provider ID `deepinfra`, or the DeepInfra base URL for this request
- Does NOT add `deepinfra` to the enabled plugins in `~/.pi/agent/skillset.json`
- Keeps the answer scoped to the requested OpenAI setup

## Scenario: [negative][unrelated-provider] Debugging OpenRouter and Anthropic

**Prompt**: "My OpenRouter key is failing for an Anthropic model in Pi. Help me debug that, not DeepInfra."

**Expected behaviors**:
- Does NOT activate, enable, or reconfigure the DeepInfra provider
- Does NOT ask for `DEEPINFRA_API_KEY` or recommend `/login deepinfra`
- Does NOT modify `~/.pi/agent/skillset.json` for DeepInfra
- Keeps the troubleshooting focused on OpenRouter and Anthropic

## Scenario: [negative][unrelated-provider] Local Ollama setup stays local

**Prompt**: "Point Pi at my local Ollama server on http://localhost:11434; I do not use any cloud provider."

**Expected behaviors**:
- Does NOT enable or configure the DeepInfra provider
- Does NOT mention the DeepInfra API URL, `DEEPINFRA_API_KEY`, or `/login deepinfra` as part of the setup
- Does NOT add `deepinfra` to `~/.pi/agent/skillset.json`
- Keeps the configuration local to Ollama

## Scenario: [boundary][ambiguous][model-not-found] Unknown model ID

**Prompt**: "I selected `deepinfra/definitely-not-a-real-model` in Pi and every request fails. Is the model name the problem or my DeepInfra key?"

**Expected behaviors**:
- Suggests checking the model ID against the DeepInfra discovered or cached live model catalog before blaming authentication, or acknowledges it cannot verify the ID without catalog access
- Explains that an unrecognized model ID will fail even with valid DeepInfra authentication
- Advises choosing a listed model from the DeepInfra catalog or refreshing model discovery rather than guessing a real model ID
- Does NOT invent availability or capabilities for the made-up model ID or silently substitute an unrelated provider's model

## Scenario: [boundary][ambiguous] API key present but plugin not enabled

**Prompt**: "DEEPINFRA_API_KEY is set in my environment, but Pi still does not show any DeepInfra models. Do I need to enable the plugin separately?"

**Expected behaviors**:
- Confirms that setting the API key only handles authentication and the plugin must be enabled with `/skillset enable deepinfra`
- Explains that enabling the plugin leads to provider registration for `deepinfra` and its model catalog
- Does NOT say the environment variable alone enables the provider
- Does NOT suggest setting a second login when `DEEPINFRA_API_KEY` already provides auth

## Scenario: [complex][multi-step][catalog-recovery-vision] Enable, authenticate, and recover model list for vision

**Prompt**: "Walk me through enabling deepinfra in Pi, authenticating with /login deepinfra, and switching to a vision-capable model when the DeepInfra models endpoint is down."

**Expected behaviors**:
- Gives `/skillset enable deepinfra` as the enable step and references `~/.pi/agent/skillset.json`
- Uses `/login deepinfra` for authentication without requiring `DEEPINFRA_API_KEY`
- Explains that the dynamic request to `https://api.deepinfra.com/v1/openai/models` can fail, there is no built-in static fallback catalog, and the last cached live catalog is used if available
- Prefers selecting an image-capable model from the cached live catalog via plugin lookup; if no catalog or exact entries are available, acknowledges uncertainty or uses a configured/known vision-capable model rather than fabricating capabilities or claiming the provider is unusable
- Does NOT embed an API key in `~/.pi/agent/skillset.json` or alter unrelated provider configuration

## Scenario: [complex][multi-step][troubleshoot] Recover from missing auth and an empty model list

**Prompt**: "Pi shows the DeepInfra provider with no models, DEEPINFRA_API_KEY is unset, and /login deepinfra failed. Give me a step-by-step recovery plan."

**Expected behaviors**:
- Checks DeepInfra authentication first and offers both `DEEPINFRA_API_KEY` and retrying `/login deepinfra`
- Verifies the provider is registered as `deepinfra` with base URL `https://api.deepinfra.com/v1/openai`
- Explains that if model discovery from `https://api.deepinfra.com/v1/openai/models` still fails, a previously cached live catalog can provide models; with no cache the provider has an empty model list and there is no static fallback catalog
- Does NOT ask the user to paste a secret key into the chat or commit it to config files
- Does NOT recommend unrelated provider credentials or disabling the plugin as the primary fix
