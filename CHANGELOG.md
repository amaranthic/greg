# Changelog

All notable changes to `greg` are documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.5] - 2026-12-19

### Added

- Centralized `LspManager` (`src/utils/lsp.ts`) wrapping Hernex's `LspEngine` for automatic tiered post-edit diagnostics (`Error` → `Warning` → `Info` → `Hint`, capped at 10 per active tier with up to 3 preview items from the next tier and remaining counts).
- Direct Hernex `afterToolHook` injection for post-edit LSP diagnostics on successful `Write`/`Edit` calls, independent of user-defined `PostToolUse` hooks.
- Exposed Hernex's `Info` (`info`) tool in the built-in and plan-mode tool catalogues and marked it read-only.
- Progressive chunk-by-chunk markdown rendering in `TextSink` (`--markdown`), flushing on `toolCallProposed`, `stepFinished`, `turnFinished`, and `finish()` with raw-text fallback if a chunk fails to render.

### Changed

- Upgraded `@amaranthic/hernex` from `0.9.2` to `0.9.5` (brings `InfoTool`, `LspEngine`, and multi-provider `WebSearchAccess` with always-on SafeSearch).
- Removed the callable `Lsp` tool from the tool catalogue and permission checks while keeping `enableLsp`, `--disable-lsp`, `--bare`, `lsp.json`, and `greg lsp` management commands.
- Updated Mintlify docs (`how-greg-works.md`, `configuration.md`, `common-workflows.md`, `permissions.md`, `auto-mode.md`, `hooks.md`, `overview.md`) for post-edit LSP diagnostics, multi-provider `WebSearch`, and `Info`.

### Removed

- Removed stale `package-lock.json` so `bun.lock` is the sole lockfile in the repository.
