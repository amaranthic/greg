---
title: "Attributions"
description: "How greg signs git commits and pull requests for transparency, and how to customize or remove attributions via prompts and repository instruction files."
---

When `greg` creates git commits or drafts pull request descriptions, it includes lightweight attribution trailers by default. These markers serve both as a clean, recognizable signature for `greg`-assisted engineering and as a transparent audit trail in your repository history.

Unlike some agent systems that expose rigid boolean flags or dedicated `settings.json` keys for commit trailers, `greg` defines attributions directly inside its system prompt (`src/utils/Prompt.ts`) and gives you full control through natural-language instructions.

<Note>
Attributions are **not** configured via `greg config` or `settings.json`. Instead, they are controlled by your prompt, repository instruction files (`AGENTS.md`, `GREG.md`, `CONTRIBUTING.md`), or `--append-system-prompt`.
</Note>

This page covers:

- [Default Attributions](#default-attributions): The exact commit trailer and pull request footer `greg` adds out of the box.
- [Why Attributions Exist](#why-attributions-exist): Transparency, auditability, and native GitHub attribution.
- [Customizing or Removing Attributions](#customizing-or-removing-attributions): Overriding via direct prompts, repository instruction files, and CLI flags.
- [Interaction with Bare Mode (`--bare`)](#interaction-with-bare-mode---bare): What happens when ambient instruction discovery is disabled.
- [Next Steps](#next-steps): Related core concepts and configuration guides.

---

## Default Attributions

Out of the box, `defaultSystemPrompt` instructs `greg` to append two attribution lines when authoring git commits or pull requests:

| Artifact                 | Default Attribution                                                     |
| :----------------------- | :---------------------------------------------------------------------- |
| **Git Commit Messages**  | `Co-Authored-By: Greg <364475602+gregamt@users.noreply.github.com>`     |
| **Pull Request Bodies**  | `Generated with [Greg](https://github.com/gregamt)`                     |

### Example Commit & PR Output

```text
feat(policy): enforce fail-closed wildcard matching for Bash rules

Co-Authored-By: Greg <364475602+gregamt@users.noreply.github.com>
```

```markdown
## Summary
- Added wildcard rule compilation for nested command arguments

Generated with [Greg](https://github.com/gregamt)
```

---

## Why Attributions Exist

Attributions balance two goals: **engineering transparency** and **clean developer craft**.

- **Auditability & Code Review Clarity**: In shared repositories, reviewers and maintainers benefit from knowing at a glance when a commit or pull request was authored or co-authored by an autonomous print agent. A consistent trailer makes it trivial to filter, audit, or review agent-generated changes in `git log`.
- **Native GitHub Signature**: The `Co-Authored-By:` git trailer is a first-class GitHub convention—it surfaces cleanly in commit metadata without cluttering the commit subject line, while the PR footer provides a minimal, understated link back to Greg.

---

## Customizing or Removing Attributions

Because `greg` does not hardcode attributions in git hooks or a separate programmatic config layer, you can change or disable them wherever you give `greg` instructions.

`defaultSystemPrompt` explicitly defers to both the user prompt and repository instruction files:

> *"Always use the following attribution unless the user explicitly says to use a different attribution or explicitly says not to use it. Also follow any rule in AGENTS.md, GREG.md, or CONTRIBUTING.md that disallows or specifies a different attribution."*

### 1. Repository Instruction Files (Recommended for Teams)

Add an attribution rule to `AGENTS.md`, `GREG.md`, or `CONTRIBUTING.md` at the root of your repository. `greg` reads these files before making changes and applies your rule consistently across all runs in that project.

<CodeGroup>
```markdown Remove Attributions (GREG.md)
# Attribution Policy
Do not add any `Co-Authored-By` trailers to git commits or "Generated with" footers to pull request descriptions.
```

```markdown Custom Attribution (AGENTS.md)
# Attribution Policy
End every git commit message with:
Co-Authored-By: Team Bot <bot@example.com>

Do not include any footer in pull request descriptions.
```
</CodeGroup>

### 2. Direct Prompt Instructions

Override or suppress attributions for a single task directly in your prompt:

```bash
# Omit attributions for this commit
greg "Stage and commit the auth fix without any Co-Authored-By attribution" \
  --permission-mode acceptEdits \
  --allowed-tools "Bash(git *)"

# Supply a custom attribution
greg "Commit these changes and sign with Co-Authored-By: Release Bot <release@acme.dev>" \
  --permission-mode acceptEdits \
  --allowed-tools "Bash(git *)"
```

### 3. System Prompt Flags (`--append-system-prompt` / `--system-prompt`)

For CI/CD pipelines or shell aliases where you want a uniform policy without editing repository files, append a rule at runtime using `--append-system-prompt` (which populates the `${rules}` section of `defaultSystemPrompt`):

```bash
greg "Commit the generated migration" \
  --append-system-prompt "Never include Co-Authored-By trailers or Generated with footers." \
  --permission-mode acceptEdits \
  --allowed-tools "Bash(git *)"
```

You can also pass `--system-prompt` to replace `defaultSystemPrompt` completely.

---

## Interaction with Bare Mode (`--bare`)

When running with `--bare`, `greg` skips ambient instruction discovery (`AGENTS.md`, `GREG.md`, `CONTRIBUTING.md`). Because `defaultSystemPrompt` is still active unless overridden, default attributions will still apply unless you suppress them via your prompt or `--append-system-prompt`.

---

## Next Steps

- [How Greg Works](/how-greg-works): Explore the 4-tier architecture, execution lifecycle, and I/O contract.
- [Configuration](/configuration): Learn about layered `settings.json` files, `greg config`, and `--bare` mode.
- [Permissions](/permissions): Control when `greg` is allowed to run `git commit` or `gh pr create` via `--allowed-tools`.
