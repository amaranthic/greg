---
title: "Auto Mode"
description: "Configure greg's AI-assisted auto permission mode, choose an effective classifier model, and apply safety best practices."
---

`greg` supports an AI-assisted **`auto` permission mode** (`--permission-mode auto`) that bridges the gap between strict manual allowlists and unrestricted execution. Instead of blocking every unknown shell command or web fetch—or blindly allowing everything like `bypassPermissions`—`auto` mode routes unmatched `Bash` and `WebFetch` calls through a dedicated **safety classifier model** before they execute.

Unlike systems that lock you into a single vendor's safety model, `greg` lets you configure **any** supported provider and model as your `--automode-model`, giving you full control over latency, cost, and safety rigor.

<Warning>
While `greg` enforces fail-closed parsing, hard `disallowedTools` gates, and strict classifier rules in code, **auto mode is only as strong as the user's stated intent and the classifier model you choose**. Pairing `auto` mode with a very small or weak model degrades both safety and reliability.
</Warning>

This page covers:

- [How Auto Mode Works](#how-auto-mode-works): Request interception, evaluation order, and fail-closed behavior.
- [Configuring an Automode Classifier](#configuring-an-automode-classifier): Setting `--automode-model` via CLI flags or `settings.json`.
- [Pros & Cons of Custom Classifier Models](#pros-cons-of-custom-classifier-models): Why model quality matters and what happens with weak models.
- [Safety Boundaries & Shared Responsibility](#safety-boundaries-shared-responsibility): What `greg` enforces in code vs. what depends on your prompt and model.
- [Choosing the Right Classifier Model](#choosing-the-right-classifier-model): Parameter guidelines, thinking models, and recommended examples.
- [Best Practices](#best-practices): Combining `auto` mode with `allowedTools`, `disallowedTools`, and sandboxing.
- [Next Steps](#next-steps): Related guides on permissions and configuration.

---

## How Auto Mode Works

When `--permission-mode auto` is active, `greg` evaluates every tool call through a deterministic pipeline before execution:

```mermaid
flowchart TD
    ToolCall["Tool Call Requested"] --> HardDeny{"Matches disallowedTools?"}
    HardDeny -->|Yes| Deny["Deny Immediately"]
    HardDeny -->|No| IsReviewed{"Is tool Bash or WebFetch?"}
    IsReviewed -->|No| Allow["Allow (Read, Write, Edit, Glob, Grep, WebSearch, Info)"]
    IsReviewed -->|Yes| HardAllow{"Matches allowedTools?"}
    HardAllow -->|Yes| Allow
    HardAllow -->|No| Classifier["Call Automode Classifier Model"]
    Classifier -->|"{ decision: 'allow' }"| Allow
    Classifier -->|"{ decision: 'block' } or Error"| DenyFailClosed["Deny (Fail-Closed)"]
```

1. **Hard Gates First**: `disallowedTools` and `allowedTools` rules are always evaluated before the classifier. Explicitly disallowed commands are blocked immediately; explicitly allowed commands execute without incurring a classifier call.
2. **Scoped Review**: Read and workspace-editing tools (`Read`, `Write`, `Edit`, `Glob`, `Grep`, `WebSearch`, `Info`) run without classifier review. Only unmatched `Bash` and `WebFetch` calls are inspected.
3. **Context-Aware Evaluation**: The classifier receives:
   - Your most recent prompt (`userPrompt`)
   - Recent chronological agent context (thinking traces, prior tool calls, and tool responses)
   - The exact `toolName` and `parameters` under review
4. **Intent First, Catastrophic Harm Second**: `AUTOMODE_SYSTEM_PROMPT` instructs the classifier to allow project-scoped actions you explicitly asked for (such as removing `node_modules` or running `git push`), while unconditionally blocking catastrophic actions even if requested (such as `rm -rf /`, `curl | bash`, privilege escalation, reading `~/.ssh/id_*` or `.env` secrets, or data exfiltration).
5. **Fail-Closed Guarantee**: `greg` retries transient classifier errors up to 5 times (`AUTOMODE_MAX_RETRIES = 5`). If the classifier returns invalid JSON, an unrecognized decision, or remains unreachable, `greg` **blocks** the tool call by default.

<Note>
**TaskManager behavior in auto mode**: `TaskManager` is coupled to `Bash` authorization and cannot be authorized independently. In auto mode, Bash is logically permitted (classifier-gated at execution), so `TaskManager` is allowed without an explicit `--allowed-tools "Bash(...)"` rule. `TaskManager` calls are not sent to the automode classifier themselves. Hard `disallowedTools` gates still apply—if `Bash` is globally disallowed, `TaskManager` is denied. See [TaskManager & Shell Coupling](/permissions#taskmanager--shell-coupling) for details.
</Note>

---

## Configuring an Automode Classifier

`--permission-mode auto` requires an `automodeModel` to be configured—either via `--automode-model` on the command line or persisted in `settings.json`. If no `automodeModel` is set, `greg` refuses to run in `auto` mode.

### Using CLI Flags

```bash
# Use a dedicated fast classifier model
greg "Run the test suite and fix any failing assertions" \
  --permission-mode auto \
  --automode-model anthropic/claude-haiku-4-5

# Reuse your primary agent model as the classifier
greg "Audit dependencies and update outdated packages" \
  -m anthropic/claude-sonnet-4-6 \
  --permission-mode auto \
  --automode-model default
```

### Persisting in `settings.json`

```bash
greg config set permissionMode auto
greg config set automodeModel anthropic/claude-haiku-4-5
```

Because the classifier uses `greg`'s standard Hernex model resolution (`normalizeModelString`, `resolveProviderApiKey`, and `resolveProviderBaseUrl`), you can mix providers freely—for example, running an Anthropic or OpenAI model as your main coding agent while using a fast NVIDIA NIM, Google Gemini, Groq, or local `compatible/` model for classification.

<Note>
Make sure the API key environment variable for your chosen `automodeModel` provider is exported (e.g., `ANTHROPIC_API_KEY`, `NVIDIA_API_KEY`, `GEMINI_API_KEY`). Credentials are resolved in memory from `process.env`.
</Note>

---

## Pros & Cons of Custom Classifier Models

Supporting any model as the automode classifier is one of `greg`'s strengths, but it introduces real trade-offs you should weigh before choosing a model.

| Aspect          | Pros of Customizing `automodeModel`                                                                | Cons / Risks of Choosing a Weak Model                                                                       |
| :-------------- | :------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------- |
| **Cost**        | Pair an expensive frontier coding model with a cheap, fast classifier model.                       | Ultra-cheap/tiny models may misclassify safe commands, wasting main-agent turns on retries and workarounds. |
| **Latency**     | Low-latency models keep `Bash` and `WebFetch` verification snappy during multi-step runs.          | Slow or overloaded endpoints bottleneck every unmatched shell command.                                      |
| **Safety**      | You can pick a high-reasoning or thinking model when working on sensitive or complex repositories. | Very small models can miss obfuscated commands, piped subshells, or indirect credential leaks.              |
| **Reliability** | Independent provider routing lets you avoid single-provider rate limits.                           | Weak instruction-followers may fail to output strict JSON, triggering fail-closed blocks and halting work.  |

---

## Safety Boundaries & Shared Responsibility

`greg`'s codebase is actively engineered to make `auto` mode as safe as possible out of the box—through fail-closed JSON validation, strict `AUTOMODE_SYSTEM_PROMPT` rules, hard `disallowedTools` precedence, and automatic pre-mutation `FileCheckpointStore` snapshots.

Even with these guardrails in place, **overall safety still depends heavily on two factors outside the codebase**:

1. **Your Prompt & Stated Intent**: The classifier's primary rule is to check whether a command aligns with what you asked for. Vague or overly broad prompts (_"do whatever it takes to clean up this machine"_) give the classifier poor signal, whereas clear, scoped prompts (_"run `bun test` and fix failing unit tests in `src/policy/`"_) give it a tight boundary to enforce.
2. **Your Classifier Model's Capability**: Semantic command review requires understanding shell syntax, chained pipes, file paths, and intent. No system prompt can fully compensate for a model that lacks the reasoning capacity to spot dangerous edge cases.

---

## Choosing the Right Classifier Model

When selecting an `--automode-model`, prioritize **strong instruction-following**, **strict JSON compliance**, and **solid reasoning over shell/URL semantics**.

### Practical Guidelines

- **Parameter Range (Rule of Thumb)**: For reliable classification, aim for models in roughly the **10B parameter minimum up to ~500B** range. Parameter count alone is not a guarantee—post-training quality, coding/shell familiarity, and reasoning ability matter more than raw numbers—but models below ~10B frequently struggle with strict JSON formatting and nuanced shell-command analysis.
- **Thinking / Reasoning Models**: Reasoning-capable models excel at catching subtle multi-step risks (such as encoded payloads or indirect exfiltration) and distinguishing legitimate project cleanup from destructive system commands, at the cost of slightly higher latency per check.
- **Fast Non-Thinking Models**: High-quality 30B+ instruction or MoE models offer an ideal balance when your workflow runs many `Bash` commands in a loop.

### Recommended Examples

- **`anthropic/claude-haiku-4-5`**: Fast, cost-effective, and consistently reliable at strict JSON output and security classification.
- **`nvidianim/nvidia/nemotron-3.5-lightning-30b-a3b`** (or `nvidia/nemotron-3.5-lightning-30b-a3b` via your configured provider): A fast 30B-class MoE model well-suited for low-latency tool-call classification.
- **`--automode-model default`**: Reuses your primary frontier model (e.g., Claude Sonnet, GPT-5, Gemini Pro) whenever maximum judgment accuracy matters more than classifier cost or speed.

---

## Best Practices

1. **Always Set Hard `disallowedTools` Boundaries**: Even in `auto` mode, explicitly block commands you never want executed under any circumstances:
   ```bash
   greg config add disallowedTools "Bash(rm -rf *)"
   greg config add disallowedTools "Bash(git push --force *)"
   ```
2. **Pre-Allow Safe, Frequent Commands**: Add routine test and inspection commands to `allowedTools` so they skip classifier round-trips entirely:
   ```bash
   greg config add allowedTools "Bash(bun test *)"
   greg config add allowedTools "Bash(git status)"
   greg config add allowedTools "Bash(git diff *)"
   ```
3. **Write Specific Prompts**: State the directory, test runner, or goal explicitly so the classifier can reject off-task `Bash` or `WebFetch` calls accurately.
4. **Use `--verbose` When Tuning**: Run with `--verbose` to observe `Automode blocked: ...` diagnostics on `stderr` and refine your `allowedTools` or model choice.
5. **Pair with Isolation in Untrusted Environments**: In automated CI/CD or when working on untrusted repositories, run `greg` inside an isolated container or VM rather than relying on an AI classifier as your sole security boundary.

---

## Next Steps

- [Permissions](/permissions): Full reference for `default`, `acceptEdits`, `plan`, `auto`, and `bypassPermissions` modes and wildcard rule syntax.
- [Configuration](/configuration): Persist `permissionMode`, `automodeModel`, `allowedTools`, and `disallowedTools` in `settings.json`.
- [Managing Providers](/model-providers): Configure API keys and endpoints for Anthropic, NVIDIA NIM, Google Gemini, OpenAI, and local gateways.
