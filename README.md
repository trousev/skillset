# Skillset Marketplace

A curated marketplace of Claude Code plugins and skills, also available as a Pi package.

## Quick Install

```bash
# Add this marketplace
claude marketplace add trousev/skillset

# Install a plugin
claude plugins install product-planning
```

## Pi

This repository is also a Pi package (`pi-package`). Install it with:

```bash
pi install git:github.com/trousev/skillset
```

Plugins are opt-in: a fresh install enables nothing. Manage them from inside Pi with `/skillset`:

- `/skillset` or `/skillset config` — interactive menu: `Space` toggles plugins, `Enter`/`Esc` closes
- `/skillset list` — list plugins with their on/off state
- `/skillset enable [plugin...]` — enable plugins (interactive selector without arguments)
- `/skillset disable [plugin...]` — disable plugins (interactive selector without arguments)
- `/skillset update` — update the skillset package and reload
- `/skillset config <plugin>` — configure plugin-specific settings (`chrome-devtools`)
- `/skillset statusline [on|off]` — toggle the Claude-style statusline (PR/branch@repo ⋅ mentioned PRs ⋅ model@window ⋅ context ⋅ elapsed ⋅ spend ⋅ cache hit rate)

Enabled plugins, statusline state, and plugin configuration are stored in `<agent-dir>/skillset.json`, so they survive updates.

## Available Plugins

| Plugin | Description |
|--------|-------------|
| [product-planning](plugins/product-planning/) | Interactive 4-step feature planning interview that produces comprehensive specs |
| [btw](plugins/btw/) | Side questions beside the conversation — separate model instance, no tools, no main-context pollution (Pi) |
| [subagents](plugins/subagents/) | Background subagents with isolated contexts that report results back automatically (Pi) |
| [deepinfra](plugins/deepinfra/) | DeepInfra model provider for Pi with dynamically discovered models and Pi-cached catalog refresh (Pi) |

## For Contributors

See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines on writing and submitting skills.

### Validation

```bash
# Validate a plugin
python3 evals/runner/validate.py plugins/product-planning

# Validate everything
python3 evals/runner/validate.py --all
```

## License

MIT
