---
title: "How Greg Works"
description: "Under the hood of greg: print agent architecture, the Hernex engine loop, fail-closed security, content-addressed checkpoints, and language servers."
---

`greg` is designed from first principles as an autonomous **print agent**. While traditional AI coding tools operate as interactive terminal chat UIs that trap your workflow inside an endless conversational loop, `greg` treats the large language model as a composable Unix command-line utility.

Powered by the [@amaranthic/hernex](https://github.com/amaranthic/hernex) agent runtime, `greg` executes complex multi-step developer tasks, reads abstract syntax trees through language servers, manages deterministic security guardrails, snapshots pre-mutation file states, and streams clean results directly to standard output.

<Note>
Whether you are a software developer using `greg` for everyday refactoring or a platform engineer embedding `greg` into automated CI/CD pipelines, this document breaks down the underlying architecture, execution cycles, and safety mechanisms.
</Note>

This page covers:

- [High-Level System Architecture](#high-level-system-architecture): The 4-tier stack spanning CLI parsing, the Hernex engine, storage layers, and tools.
- [The Print Agent I/O Contract](#the-print-agent-io-contract): Stream separation, Unix piping, and clean `stdout` composability.
- [The Agent Execution Lifecycle](#the-agent-execution-lifecycle): Sequence diagram of turns, hooks, model invocations, and tool dispatches.
- [Deterministic Permission Engine](#deterministic-permission-engine): Fail-closed security, declarative permission modes, and wildcard policy matching.
- [Content-Addressed Delta Checkpoints](#content-addressed-delta-checkpoints): Pre-mutation SHA-256 snapshots and conflict-free rollbacks.
- [Persistent Workspace Threads](#persistent-workspace-threads): On-disk transcript persistence, workspace isolation, and turn time travel.
- [Native Language Server Protocol (LSP)](#native-language-server-protocol-lsp): Automatic tiered post-edit diagnostics via `LspEngine`.
- [POSIX Process Exit Codes](#posix-process-exit-codes): Deterministic exit code contracts for shell and CI scripting.
- [Next Steps](#next-steps): Guided links to deeper guides.

---

## High-Level System Architecture

`greg` is structured into four decoupled layers, ensuring that CLI flag resolution, engine orchestration, security enforcement, and filesystem operations remain strictly isolated:

```mermaid
flowchart TD
    subgraph CLI ["1. CLI & Interface Layer"]
        Input["CLI Flags & Stdin Pipeline"] --> Dispatcher["Command Dispatcher (Commander.js)"]
        Dispatcher --> ConfigResolver["Settings & Credential Resolver"]
    end

    subgraph Runtime ["2. Hernex Agent Engine"]
        ConfigResolver --> Engine["Hernex AgentEngine Loop"]
        Engine --> ModelRouter["First-Slash Model Router"]
        ModelRouter --> Provider["AI Provider Adapter (Anthropic, Gemini, OpenAI, etc.)"]
    end

    subgraph SecurityStorage ["3. Policy Guardrails & Storage"]
        Engine --> Policy["Fail-Closed Policy Engine"]
        Engine --> CheckpointStore["FileCheckpointStore (SHA-256 Snapshots)"]
        Engine --> ThreadStore["FileThreadStore (Workspace Transcripts)"]
    end

    subgraph Tools ["4. Tool Catalogue"]
        Policy --> Registry["Authorized Tool Registry"]
        Registry --> Read["Read / Glob / Grep"]
        Registry --> Write["Write / Edit"]
        Registry --> Bash["Bash Execution"]
        Registry --> Web["WebFetch / WebSearch / Info"]
    end
```

### The 4 Architectural Tiers

| Tier                    | Component                  | Responsibility                                                                                                    |
| :---------------------- | :------------------------- | :---------------------------------------------------------------------------------------------------------------- |
| **1. CLI & Interface**  | `src/cli/` & `src/output/` | Argument parsing, reading piped `stdin`, stream multiplexing (`stdout` vs `stderr`), and ANSI formatting.         |
| **2. Engine Runtime**   | `@amaranthic/hernex`       | Multi-turn reasoning loops, streaming token decoders, model fallbacks, and lifecycle hook orchestration.          |
| **3. Policy & Storage** | `src/policy/` & `~/.greg/` | Deterministic fail-closed authorization, wildcard pattern compilation, delta checkpoints, and thread persistence. |
| **4. Tool Catalogue**   | `ToolRegistry`             | Real-world capabilities: filesystem mutations, shell execution, and web access (`WebFetch` / `WebSearch`).        |

---

## The Print Agent I/O Contract

The central design philosophy of `greg` is strict **stream isolation**. In standard terminal programming, mixing interactive diagnostic messages with output data makes piping to tools like `jq`, `sed`, or clipboard utilities impossible without noisy scraping.

`greg` enforces a clean I/O separation:

```
                   +------------------+
  stdin (pipes)    |                  |   stdout (clean Markdown/code)
------------------>|      greg        |-------------------------------->
                   |   Print Agent    |
                   |                  |   stderr (diagnostics & telemetry)
                   +------------------+-------------------------------->
```

### 1. Standard Input (`stdin`)

When data is piped into `greg` (e.g. `cat error.log | greg "Diagnose this"`), the CLI automatically buffers standard input up to 512 KiB (`maxStdinBufferBytes`), injects it into the initial prompt context, and executes without waiting for keyboard interaction.

### 2. Standard Output (`stdout`)

Standard output is reserved exclusively for the model's final response text, generated source code, or structured JSON (when `--output-format json` or `--output-format stream-json` is requested). Output redirection (`greg "..." > file.ts`) produces completely clean files without terminal control characters.

### 3. Standard Error (`stderr`)

All runtime telemetry—turn counters, token metrics, tool call notices with targets (e.g. `-> tool: Read "src/index.ts"`), LSP status, and permission denials—are routed strictly to standard error.

---

## The Agent Execution Lifecycle

When you trigger a command such as `greg "Fix unit tests" --permission-mode acceptEdits`, the execution loop proceeds through a deterministic sequence:

```mermaid
sequenceDiagram
    autonumber
    actor User as Terminal / CI
    participant CLI as Greg CLI
    participant Engine as Hernex Engine
    participant Policy as Policy Engine
    participant Checkpoint as Checkpoint Store
    participant Model as Frontier Model
    participant Tools as Local Tools / LSP

    User->>CLI: Execute prompt + CLI flags
    CLI->>CLI: Resolve config & credentials
    CLI->>Engine: Initialize turn loop
    loop Turn Execution Cycle
        Engine->>Model: Dispatch prompt + history + tool schemas
        Model-->>Engine: Stream tokens + emit tool call requests
        Engine->>CLI: Stream answer chunks to stdout
        alt Model requests Tool Execution
            Engine->>Policy: Authorize tool call (toolName, params)
            alt Decision is DENIED
                Policy-->>Engine: Deny with reason
                Engine->>CLI: Write denial to stderr
                Engine->>Model: Inject rejection message into context
            else Decision is ALLOWED
                Policy-->>Engine: Approve execution
                opt Tool mutates filesystem (Write / Edit)
                    Engine->>Checkpoint: Capture SHA-256 pre-mutation snapshot
                    Checkpoint-->>Engine: Snapshot recorded
                end
                Engine->>Tools: Dispatch tool execution
                Tools-->>Engine: Return execution outcome / stdout
                Engine->>Model: Return tool result message
            end
        end
    end
    Engine->>User: Turn finished (Exit Code 0)
```

### The Turn Step Breakdown

1. **Ambient Configuration Ingestion**: Resolves project-level `.greg/settings.json`, environment variables, and CLI overrides.
2. **Session Thread Hydration**: Reads persistent history from `~/.greg/threads/<id>.json`. If `-c` is passed, loads the latest workspace session.
3. **Model Request Dispatch**: Connects to the target model provider via Hernex's first-slash routing adapter, attaching JSON schemas for authorized tools.
4. **Streaming & Tool Interception**: Model tokens stream to `stdout` in real time. If the model emits structured tool calls, execution pauses for authorization.
5. **Fail-Closed Policy Check**: Every tool call is evaluated against the active permission mode and wildcard allow/deny rules.
6. **Pre-Mutation Checkpointing**: If a tool will modify or create a file, `FileCheckpointStore` records the exact file content and SHA-256 hash before disk writes occur.
7. **Tool Execution & Feedback**: The tool runs, captures output/errors, and feeds results back to the model for subsequent turns until the agent finishes.

---

## Deterministic Permission Engine

Security in `greg` is **fail-closed**: any tool call that is not explicitly authorized is immediately denied. In non-interactive print mode, `greg` never blocks on keyboard confirmation prompts—unauthorized actions fail fast.

```mermaid
stateDiagram-v2
    [*] --> CheckMode

    CheckMode --> PlanMode: Mode is "plan"
    CheckMode --> BypassMode: Mode is "bypassPermissions"
    CheckMode --> EvaluateRules: Mode is "default" or "acceptEdits"

    PlanMode --> DenyExecution: Tool is Write, Edit, or Bash
    PlanMode --> AllowExecution: Tool is Read, Glob, Grep, WebFetch, WebSearch, Info

    BypassMode --> AllowExecution: Unrestricted

    EvaluateRules --> CheckDisallowed: Check --disallowed-tools
    CheckDisallowed --> DenyExecution: Matches Disallowed Pattern
    CheckDisallowed --> CheckAllowed: No Disallowed Match

    CheckAllowed --> AllowExecution: Matches --allowed-tools
    CheckAllowed --> CheckFileOps: Mode is "acceptEdits"

    CheckFileOps --> AllowExecution: Tool is Read, Write, or Edit
    CheckFileOps --> DenyExecution: Other tool (e.g. unauthorized Bash)

    AllowExecution --> [*]
    DenyExecution --> [*]
```

### The 4 Permission Modes

| Permission Mode     | Read Tools (`Read`, `Glob`, `Grep`, `Info`) | File Mutations (`Write`, `Edit`) | Shell Execution (`Bash`)           | Primary Use Case                                     |
| :------------------ | :------------------------------------------ | :------------------------------- | :--------------------------------- | :--------------------------------------------------- |
| `default`           | Allowed                                     | Denied                           | Denied (unless explicitly allowed) | Safe codebase exploration and analysis.              |
| `acceptEdits`       | Allowed                                     | Allowed                          | Denied (unless explicitly allowed) | Autonomous code writing, bug fixes, and refactoring. |
| `plan`              | Allowed                                     | Hidden                           | Hidden                             | Architectural reconnaissance before disk changes.    |
| `bypassPermissions` | Allowed                                     | Allowed                          | Allowed                            | Trusted CI/CD runners or isolated containers.        |

### Wildcard Scoped Allow Rules

You can grant granular execution rights to specific shell commands or file paths using PascalCase tool rules:

```bash
# Allow file edits AND running bun test, but deny any other shell command
greg "Fix failing tests" \
  --permission-mode acceptEdits \
  --allowed-tools "Bash(bun test *)"

# Restrict file mutations to a specific directory
greg "Update docs" \
  --allowed-tools "Write(docs/*)" "Edit(docs/*)"
```

Rules are compiled into anchored regular expressions (`src/policy/ruleMatch.ts`), supporting wildcard glob expansion (`*`), escaped characters, and argument boundaries.

---

## Content-Addressed Delta Checkpoints

Unlike tools that rely on Git commits (polluting your commit history with intermediate agent attempts), `greg` maintains an out-of-band content-addressed store powered by Hernex's `FileCheckpointStore`.

```mermaid
flowchart LR
    subgraph PreMutation ["Pre-Mutation Capture"]
        FileOnDisk["File on Disk (v1)"] --> HashEngine["Compute SHA-256 Hash"]
        HashEngine --> Snapshot["Store v1 in ~/.greg/checkpoints/"]
    end

    subgraph Mutation ["Disk Mutation"]
        Snapshot --> AgentWrite["Agent Applies Edit"]
        AgentWrite --> NewFile["Modified File on Disk (v2)"]
    end

    subgraph Rollback ["Instant Restoration"]
        NewFile --> CheckpointRestore["greg checkpoints restore 1"]
        Snapshot -.->|Copy back v1| CheckpointRestore
        CheckpointRestore --> RestoredFile["Restored File on Disk (v1)"]
    end
```

### Checkpoint Guarantees

1. **Pre-Mutation Atomicity**: Checkpoints record file states _before_ mutations occur. If a tool writes 5 files and crashes on the 6th, the pre-mutation state of all 6 files is preserved.
2. **Content-Addressed Blob Deduplication**: Rather than creating duplicate copies of entire repositories, Hernex stores unique file contents in a global content-addressed store at `~/.greg/blobs/sha256/<hash>`. Multiple checkpoints referencing the same file content share identical blob entries.
3. **Thread-Scoped Manifests**: Each thread maintains its own manifest at `~/.greg/threads/<id>/checkpoints/manifest.json` using a version 2 envelope (`{ version: 2, checkpoints: [...] }`), tracking sequence numbers, UUIDs, labels, turn indices, and SHA-256 pre/post state hashes.
4. **External Conflict Detection**: When restoring with `greg checkpoints restore <id>`, `greg` compares current disk hashes against post-mutation states. If you modified files externally, restoration halts to prevent accidental overwrites unless `--force` is passed.
5. **Dry-Run Inspection**: You can preview what files will be restored, deleted, or conflicted before touching disk using `--dry-run`:
   ```bash
   greg checkpoints restore 1 --dry-run
   ```

---

## Persistent Workspace Threads

`greg` persists conversation sessions under `~/.greg/threads/<thread-id>/` (or `$GREG_HOME_DIR/threads/<thread-id>/`). Sessions are automatically partitioned by your current working directory (`process.cwd()`).

### On-Disk Thread Layout

Inside each thread directory, `FileThreadStore` maintains three core files:

```
~/.greg/
├── threads/
│   └── <thread-id>/
│       ├── thread.json              # Metadata: title, workingDirectory, model, turnCount, status
│       ├── transcript.jsonl         # Append-only JSONL log: user prompts, model messages, tool events
│       └── checkpoints/
│           └── manifest.json        # Manifest tracking recorded pre-mutation snapshots for this thread
├── blobs/
│   └── sha256/
│       └── <hash>                   # Global content-addressed snapshot blobs
└── locks/
    └── threads/
        └── <thread-id>.lock         # Advisory file locks preventing concurrent turn corruption
```

### Session Lifecycle & Time Travel

```
Turn 1: "Add User schema in src/models.ts"          [Checkpoint #1 Recorded]
   |
Turn 2: "Add validation helper in src/utils.ts"    [Checkpoint #2 Recorded]
   |
Turn 3: "Add unit tests in tests/user.test.ts"     [Checkpoint #3 Recorded]
   |
   +---> Branch with --resume-session-at 2:
         "Let's switch from Zod to Valibot instead" (Discards Turn 3 context)
```

- **Continuing Tasks (`-c`)**: Reads the most recently updated thread for the current directory and appends the new instruction.
- **1-Based Turn Indexing (`--resume-session-at <index>`)**: Truncates the active conversation to the exact turn count specified, allowing you to branch or explore alternate architectures without polluting model context.

---

## Native Language Server Protocol (LSP)

Rather than relying on the model to remember to invoke a separate LSP tool, `greg` injects **automatic post-edit diagnostics** directly through Hernex's `afterToolHook` (`additionalContext`). This is managed by `LspManager` in `src/utils/lsp.ts` on top of Hernex's `LspEngine`.

It runs independently of user-defined `PostToolUse` hooks in `hooks.json`, and is lazy: the underlying language server process only starts on the first successful `Write` or `Edit` to a file whose extension matches a configured server.

### Enabling Post-Edit LSP Diagnostics

By default, `enableLsp` is set to `false` in settings to ensure instant startup for general-purpose text tasks. To enable automatic post-edit diagnostics globally:

```bash
greg config set enableLsp true
```

When enabled (and neither `--disable-lsp` nor `--bare` is passed), `greg` checks your registered servers in `lsp.json` or falls back to its curated default catalog in `src/utils/lsp.ts`.

### Curated Default Server Catalog

| Language            | Server Identifier | Command & Args                        | Handled Extensions                           |
| :------------------ | :---------------- | :------------------------------------ | :------------------------------------------- |
| **TypeScript / JS** | `typescript`      | `typescript-language-server --stdio`  | `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs` |
| **Python**          | `python`          | `pyright-langserver --stdio`          | `.py`, `.pyi`                                |
| **Go**              | `go`              | `gopls`                               | `.go`                                        |
| **Rust**            | `rust`            | `rust-analyzer`                       | `.rs`                                        |
| **CSS**             | `css`             | `vscode-css-language-server --stdio`  | `.css`, `.scss`, `.less`                     |
| **HTML**            | `html`            | `vscode-html-language-server --stdio` | `.html`, `.htm`                              |
| **JSON**            | `json`            | `vscode-json-language-server --stdio` | `.json`, `.jsonc`                            |

### Tiered Diagnostic Levels

To keep noisy warnings or hints from drowning out real errors, diagnostics are grouped by severity and emitted in a strict cascade (`Error` → `Warning` → `Info` → `Hint`):

| Highest Present Severity | What Gets Injected into Model Context                                                   |
| :----------------------- | :-------------------------------------------------------------------------------------- |
| **Errors**               | Up to `10` errors + up to `3` warnings preview, plus counts of any remaining items.     |
| **Warnings** (no errors) | Up to `10` warnings + up to `3` info items preview, plus counts of any remaining items. |
| **Info**                 | Up to `10` info items + up to `3` hints preview, plus count of any remaining hints.     |
| **Hints**                | Up to `10` hints, plus count of any remaining hints.                                    |
| **None**                 | Nothing is injected (zero extra tokens).                                                |

```text
[LSP diagnostics for src/foo.ts — 2 errors, 4 warnings, 1 info]
- ERROR 12:5 (ts 2322): Type 'string' is not assignable to type 'number'.
- ERROR 24:10 (ts 2304): Cannot find name 'bar'.
- WARN 8:7 (ts 6133): 'unused' is declared but its value is never read.
(...and 3 more warnings, 1 info)
```

<Note>
If a language server binary is not installed, crashes, or times out, `greg` logs a one-time warning and never fails the underlying `Write` or `Edit` tool call.
</Note>

### Managing Language Servers (`greg lsp`)

You can register custom language servers (e.g. `gopls`, `clangd`, `zls`, or `solc`) using the `greg lsp` subcommand tree:

```bash
# List all active language servers
greg lsp list

# Register a custom language server
greg lsp add gopls --command gopls --extensions .go

# Temporarily disable LSP diagnostics for a quick prompt
greg "Refactor src/format.ts" --disable-lsp
```

---

## Multi-Provider Web Search (`WebSearch`)

The built-in `WebSearch` tool is powered by Hernex's `WebSearchAccess` router with automatic failover, cooldown tracking, bounded LRU caching (`15 min` TTL, `256` entries, `8 MB`), and SafeSearch always enforced **ON**:

1. **Keyed providers** (checked in order when configured): `searxng` → `brave` → `serper` → `tavily` → `exa` → `firecrawl` → `parallel` → `tinyfish`
2. **Shuffled keyless pool**: MCP/API backends (`exa`, `tavily`, `firecrawl`, `parallel`, `tinyfish`)
3. **Fallback**: Balanced DuckDuckGo HTML/Lite search with jitter and anomaly cooldowns

See [Configuration](/configuration#environment-variables) for the optional provider environment variables.

---

## POSIX Process Exit Codes

For automation and CI/CD pipelines, `greg` adheres to standard POSIX process exit contracts. Shell scripts can inspect `$?` to branch deterministically:

| Exit Code | Constant           | Meaning                                                                 | Shell Handling Recommendation                           |
| :-------: | :----------------- | :---------------------------------------------------------------------- | :------------------------------------------------------ |
|  **`0`**  | `success`          | Agent execution completed successfully.                                 | Proceed to subsequent pipeline stages.                  |
|  **`1`**  | `runtimeError`     | Runtime exception, model failure, or uncaught error.                    | Inspect standard error log and fail build.              |
|  **`2`**  | `permissionDenied` | Operation aborted because a tool was denied under fail-closed security. | Check `--permission-mode` or `--allowed-tools`.         |
|  **`4`**  | `timeout`          | Wall-clock execution exceeded the configured `--timeout`.               | Retry with higher timeout or increase reasoning budget. |

---

## Next Steps

Now that you have a comprehensive understanding of `greg`'s internal mechanics:

- [Quickstart](/quickstart): Walk through your first practical task from start to finish.
- [Managing Providers](/model-providers): Configure frontier models, reasoning effort, and fallback chains.
- [Managing Threads](/threads): Master session branching, checkpoints, and time-travel rollbacks.
- [Common Workflows](/common-workflows): Explore real-world recipes for exploration, refactoring, and test automation.
