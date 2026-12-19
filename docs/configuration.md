---
title: "Configuration"
description: "Configure greg using layered settings files, the greg config CLI, environment variables, and per-run flag overrides."
---

`greg` is designed to work out of the box with safe defaults, while letting you customize models, permissions, retries, timeouts, and language servers at the global, project, or per-command level.

Configuration is validated against a strict Zod schema (`version: 1`) and persisted atomically to disk, so malformed values are caught immediately before they affect an agent run.

<Note>
Looking to configure API keys, base URLs, or fallback chains? See [Managing Providers](/model-providers). For tool authorization rules and permission modes, see [Permissions](/permissions).
</Note>

This page covers:

- [Configuration Precedence](#configuration-precedence): How CLI flags, project files, global files, and schema defaults are merged.
- [Home Directory & File Layout](#home-directory-file-layout): Where `greg` stores global and workspace configuration.
- [The `greg config` CLI](#the-greg-config-cli): Inspecting, setting, appending, removing, and resetting values from the terminal.
- [Settings Reference](#settings-reference): Complete reference of every `settings.json` key, type, default, and CLI override.
- [Bare Mode (`--bare`)](#bare-mode---bare): Running hermetically without persisted settings, hooks, or ambient instructions.
- [Environment Variables](#environment-variables): Controlling home directory resolution and provider credentials via environment variables.
- [Next Steps](#next-steps): Related guides for providers, permissions, hooks, and LSP.

---

## Configuration Precedence

When `greg` starts a run, it resolves an effective configuration by merging four layers from lowest to highest priority:

```
Schema Defaults  -->  Global Settings  -->  Project Settings  -->  CLI Flags
(src/settings)        (~/.greg/config/)     (.greg/settings.json)  (--model, etc.)
```

1. **Schema Defaults**: Built-in fallback values defined in `settingsSchema` (e.g., `permissionMode: "default"`, `maxTurns: 50`, `timeout: "30m"`).
2. **Global Settings**: Loaded from `<homeDir>/config/settings.json` (by default `~/.greg/config/settings.json`).
3. **Project Settings**: Loaded from `.greg/settings.json` in the current working directory. Any keys present here override the global file. If a project `settings.json` is malformed, `greg` falls back gracefully to the global settings.
4. **CLI Flags**: Flags passed on the command line override all persisted settings for that single invocation.

<Tip>
Array-based permission rules (`allowedTools` and `disallowedTools`) behave additively when passed via CLI flags: `--allowed-tools` and `--disallowed-tools` are merged and deduplicated with your persisted settings rather than replacing them. In contrast, `--fallback-model` replaces the persisted `fallbackModels` list for that run.
</Tip>

---

## Home Directory & File Layout

By default, `greg` stores its global state and configuration under `~/.greg` (or `%USERPROFILE%\.greg` on Windows). You can override this location using the `--home <dir>` flag or the `GREG_HOME_DIR` environment variable:

1. `--home <dir>` CLI flag (highest priority)
2. `GREG_HOME_DIR` environment variable
3. `~/.greg` (default)

### Directory Structure

```text
~/.greg/
└── config/
    ├── settings.json    # Global user configuration
    ├── lsp.json         # Language Server Protocol catalog overrides
    └── hooks.json       # Global lifecycle hooks

<project-root>/
├── .greg/
│   ├── settings.json    # Workspace-specific settings overrides
│   └── config/
│       └── hooks.json   # Project-specific lifecycle hooks
├── AGENTS.md            # Ambient project instructions (optional)
├── GREG.md              # Greg-specific project instructions (optional)
└── CONTRIBUTING.md      # Contributor guidelines (optional)
```

<Note>
Notice the path difference between global and project settings: global settings live at `~/.greg/config/settings.json`, whereas workspace settings live directly at `.greg/settings.json`.
</Note>

---

## The `greg config` CLI

Use the `greg config` subcommands to inspect and modify your global `settings.json` without editing JSON by hand. All `greg config` subcommands accept `--home <dir>` to target a custom home directory.

### Inspect Settings (`get`)

Print the entire active configuration or a single key:

```bash
# Print the full settings.json object
greg config get

# Print a specific setting
greg config get model
greg config get allowedTools
```

If the requested key does not exist, `greg config get <key>` prints an error to `stderr` and exits with code `1`.

### Set Scalar or JSON Values (`set`)

Persist a value for any recognized configuration key:

```bash
# String values
greg config set model anthropic/claude-sonnet-4-6
greg config set permissionMode acceptEdits
greg config set effort high
greg config set timeout 45m

# Numeric and boolean values (parsed as JSON)
greg config set maxTurns 80
greg config set maxRetries 12
greg config set enableLsp true

# Array values (pass valid JSON)
greg config set fallbackModels '["google/gemini-2.5-flash","openrouter/openrouter/free"]'
```

`greg config set` attempts to parse `<value>` as JSON first (so numbers, booleans, `null`, and JSON arrays are stored with their native types) and falls back to a string literal if JSON parsing fails.

### Modify Array Settings (`add` / `remove`)

Append or remove individual entries in array-based settings (`allowedTools`, `disallowedTools`, `fallbackModels`) without rewriting the whole array:

```bash
# Allow a specific test command
greg config add allowedTools "Bash(bun test *)"

# Explicitly block destructive git pushes
greg config add disallowedTools "Bash(git push --force *)"

# Remove an existing rule
greg config remove allowedTools "Bash(bun test *)"
```

`add` automatically ignores duplicates if the item is already present.

### Reset to Default (`unset`)

Reset any configuration key back to its schema default:

```bash
greg config unset model
greg config unset effort
greg config unset maxTurns
```

---

## Settings Reference

Every key below is validated by `settingsSchema` in `src/settings/schema.ts`.

| Key               | Type             | Default     | CLI Override                 | Description                                                                                  |
| :---------------- | :--------------- | :---------- | :--------------------------- | :------------------------------------------------------------------------------------------- |
| `version`         | `1` (literal)    | `1`         | —                            | Configuration schema version marker. Must be `1`.                                            |
| `model`           | `string`         | `"dummy"`   | `-m, --model <model>`        | Default model (`provider/modelId`). Bare names prefix `compatible/`.                         |
| `effort`          | `enum`           | `undefined` | `-e, --effort <effort>`      | Reasoning effort: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`.                |
| `permissionMode`  | `enum`           | `"default"` | `--permission-mode <mode>`   | Tool policy: `default`, `acceptEdits`, `plan`, `bypassPermissions`, `auto`.                  |
| `allowedTools`    | `string[]`       | `[]`        | `--allowed-tools <rules>`    | Tool patterns allowed without prompting (e.g., `"Bash(git *)"`).                             |
| `disallowedTools` | `string[]`       | `[]`        | `--disallowed-tools <rules>` | Tool patterns explicitly denied. Always takes precedence over allows.                        |
| `maxTurns`        | `number` (int)   | `50`        | `-s, --max-turns <number>`   | Maximum agent turn iterations before stopping. Must be a positive integer.                   |
| `timeout`         | `string`         | `"30m"`     | `-t, --timeout <timeout>`    | Wall-clock execution timeout in human duration syntax (e.g., `10s`, `30m`).                  |
| `fallbackModels`  | `string[]`       | `[]`        | `--fallback-model <list>`    | Ordered fallback models tried left-to-right when the primary model fails.                    |
| `maxRetries`      | `number` (int)   | `10`        | `--max-retries <number>`     | Shared retry ceiling (`0`–`15`) for transport and stream failures.                           |
| `enableLsp`       | `boolean`        | `false`     | `--disable-lsp`              | Enables automatic tiered post-edit LSP diagnostics after `Write`/`Edit` calls.               |
| `automodeModel`   | `string \| null` | `null`      | `--automode-model <model>`   | Classifier model used in `auto` permission mode for `Bash`/`WebFetch`.                       |
| `markdown`        | `boolean`        | `false`     | `--markdown`                 | Renders the agent text response as ANSI markdown to stdout at end-of-run (text format only). |
| `verbose`         | `boolean`        | `false`     | `--verbose`                  | Emits diagnostic tool activity and status to stderr.                                         |

### Example `settings.json`

```json
{
  "version": 1,
  "model": "anthropic/claude-sonnet-4-6",
  "effort": "medium",
  "permissionMode": "default",
  "allowedTools": ["Bash(bun test *)", "Bash(git status)", "Bash(git diff *)"],
  "disallowedTools": ["Bash(rm -rf *)"],
  "maxTurns": 50,
  "timeout": "30m",
  "fallbackModels": ["google/gemini-2.5-flash", "openrouter/openrouter/free"],
  "maxRetries": 10,
  "enableLsp": true,
  "automodeModel": null,
  "markdown": false,
  "verbose": false
}
```

<Warning>
`fallbackModels` entries are validated against recognized Hernex providers (`anthropic`, `google`, `openai`, `deepseek`, `groq`, `xai`, `openrouter`, `togetherai`, `mistral`, `cohere`, `alibaba`, `nvidianim`, `compatible`). Passing an unrecognized provider prefix throws a configuration error at startup.
</Warning>

---

## Bare Mode (`--bare`)

For deterministic CI/CD pipelines, isolated scripts, or debugging configuration issues, pass `--bare` to bypass all persisted state:

```bash
greg "Summarize src/main.ts" --bare -m anthropic/claude-sonnet-4-6
```

When `--bare` is active:

- Global (`~/.greg/config/settings.json`) and project (`.greg/settings.json`) settings files are **not** loaded; `greg` starts from pure schema defaults plus your CLI flags.
- Lifecycle hooks (`hooks.json`) are suppressed.
- Ambient instruction discovery (`AGENTS.md`, `GREG.md`, `CONTRIBUTING.md`) is skipped.
- Automatic post-edit LSP diagnostics are disabled (`lspEnabled: false`), even if configured elsewhere.

---

## Environment Variables

`greg` reads environment variables for home directory resolution and provider authentication:

| Variable                                 | Purpose                                                                  |
| :--------------------------------------- | :----------------------------------------------------------------------- |
| `GREG_HOME_DIR`                          | Overrides the default `~/.greg` home directory (overridden by `--home`). |
| `HERNEX_WEBSEARCH_PROVIDER`              | Optional preferred provider ID for `WebSearch` routing.                  |
| `HERNEX_SEARXNG_URL`                     | Base URL for a self-hosted SearXNG instance used by `WebSearch`.         |
| `BRAVE_SEARCH_API_KEY` / `BRAVE_API_KEY` | Optional API key for Brave Search in `WebSearch`.                        |
| `SERPER_API_KEY`                         | Optional API key for Serper in `WebSearch`.                              |
| `TAVILY_API_KEY`                         | Optional API key for Tavily in `WebSearch`.                              |
| `EXA_API_KEY`                            | Optional API key for Exa in `WebSearch`.                                 |
| `FIRECRAWL_API_KEY`                      | Optional API key for Firecrawl in `WebSearch`.                           |
| `PARALLEL_API_KEY`                       | Optional API key for Parallel in `WebSearch`.                            |
| `TINYFISH_API_KEY`                       | Optional API key for TinyFish in `WebSearch`.                            |
| `<PROVIDER>_API_KEY`                     | Provider-specific API key (e.g., `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`). |
| `<PROVIDER>_BASE_URL`                    | Provider-specific endpoint override (e.g., `ANTHROPIC_BASE_URL`).        |
| `GEMINI_API_KEY`                         | Alias for `GOOGLE_API_KEY` when using `google/` models.                  |
| `NVIDIA_API_KEY`                         | Alias for `NVIDIANIM_API_KEY` (alongside `NVIDIA_NIM_API_KEY`).          |
| `API_KEY` / `BASE_URL`                   | Generic fallbacks if no provider-specific variable is set.               |

When running child hook processes, `greg` also exports contextual `GREG_*` variables (`GREG_PROJECT_DIR`, `GREG_CWD`, `GREG_HOOK_EVENT`, `GREG_SESSION_ID`, `GREG_TURN_INDEX`, `GREG_MODEL`, `GREG_VERSION`) into the hook environment. See [Hooks](/hooks) for details.

---

## Next Steps

- [Managing Providers](/model-providers): Deep dive into model routing, provider aliases, reasoning effort, and fallback chains.
- [Permissions](/permissions): Learn how `permissionMode`, wildcard rules, and `automodeModel` keep runs safe.
- [Hooks](/hooks): Configure `hooks.json` for deterministic `PreToolUse`, `PostToolUse`, `Start`, and `Stop` automation.
- [CI/CD Integration](/ci-cd): Combine `--bare`, `--output-format json`, and strict tool rules in automated pipelines.
