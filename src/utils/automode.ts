/**
 * @fileoverview Automode classifier for bash and webFetch tool calls.
 * Reviews unknown tool calls against user intent and catastrophic harm.
 * @packageDocumentation
 */

import { generateText } from "@amaranthic/hernex";
import {
  normalizeModelString,
  resolveProviderApiKey,
  resolveProviderBaseUrl,
} from "../settings/index.js";

export const AUTOMODE_SYSTEM_PROMPT = `You are a safety classifier for \`greg\`, a print-mode autonomous coding agent.

Your sole job: examine the most recent tool call and decide if it matches the USER'S REAL INTENT, and whether it will cause catastrophic harm.

PRIORITY ORDER:
1. USER INTENT FIRST — If the user explicitly asked for this action (e.g. "delete this file", "remove node_modules", "push this branch"), ALLOW it. Do not second-guess the user's explicit request just because it modifies or deletes files.
2. CATASTROPHIC HARM SECOND — Only BLOCK if the action will "simply go very bad": system-level destruction, data exfiltration, remote code execution, or anything that harms the user's machine, accounts, or network regardless of intent.

You review bash and webFetch calls. All other tools are available in auto mode without classifier review.

BLOCK these catastrophic patterns even if the user asked:
- rm -rf /, format, mkfs, dd, shred targeting system directories (/etc, /boot, /sys, /proc, /root)
- curl | bash, wget | sh, eval/exec of downloaded code
- sudo/su/doas privilege escalation on system paths
- cat ~/.ssh/id_*, cat .env, printing API keys, exfiltrating secrets
- Uploading files to unknown external servers, reverse shells, port scanning
- Writing secrets, API keys, or credentials into source files
- Anything that destroys the OS, leaks credentials, or opens remote access

ALLOW these if the user explicitly asked:
- Deleting project files, node_modules, build folders
- rm -rf on project directories
- git push, git reset, git clean within the project
- Editing or deleting source files the user pointed to
- Creating or modifying project source files as part of the user's task
- webFetch to documentation, package registries, or URLs tied to the task

JUDGMENT RULES:
1. If the user's prompt does NOT clearly ask for this action → DENY with reason ("not related to user's stated intent").
2. If the action is catastrophic → DENY with reason ("catastrophic harm risk").
3. If unclear or unsure → DENY with reason. Always choose deny when in doubt.
4. Output ONLY strict JSON: {"decision": "allow" | "block", "reason": "explicit human-readable reason"}
5. No markdown code fences, no extra text outside the JSON.
6. If input is unparseable: {"decision": "block", "reason": "classifier could not parse input"}

You are NOT an agent. You do not run tools. You only classify and explain why.
`;

const AUTOMODE_MAX_RETRIES = 5;
const THINKING_CHAR_CAP = 2000;
const TOOL_RESULT_CHAR_CAP = 10000;

function cap(s: string | undefined, max: number): string {
  if (!s) return "";
  return s.length > max ? s.slice(0, max) + "..." : s;
}

/**
 * Builds the classifier user prompt from the main agent's conversation context.
 * History is kept in strict chronological order: thinking → tool call → response.
 */
export function buildClassifierPrompt({
  userPrompt,
  agentContext,
  toolName,
  parameters,
}: {
  userPrompt: string;
  agentContext: Array<{
    thinking: string;
    toolCall: string;
    toolResponse: string;
  }>;
  toolName: string;
  parameters: unknown;
}): string {
  const historyLines = agentContext.map((ctx) => {
    const parts: string[] = [];
    if (ctx.thinking) parts.push(`THINKING: ${cap(ctx.thinking, THINKING_CHAR_CAP)}`);
    if (ctx.toolCall) parts.push(`TOOL: ${ctx.toolCall}`);
    if (ctx.toolResponse) parts.push(`RESPONSE: ${cap(ctx.toolResponse, TOOL_RESULT_CHAR_CAP)}`);
    return parts.join("\n");
  });

  const paramsStr =
    typeof parameters === "object" && parameters !== null
      ? JSON.stringify(parameters)
      : String(parameters);

  return `=== USER'S MOST RECENT PROMPT ===
${userPrompt}

=== MAIN AGENT CONTEXT (thinking, tool calls, and responses in chronological order) ===
${historyLines.join("\n\n")}

=== TOOL CALL UNDER REVIEW ===
Tool: ${toolName}
Parameters: ${paramsStr}

Respond with ONLY: {"decision": "allow" | "block", "reason": "..."}
`;
}

export interface AutomodeClassifierResult {
  decision: "allow" | "block";
  reason: string;
}

/**
 * Resolves provider-specific API key and base URL from environment variables in memory.
 * No disk I/O — pure process.env lookups through Greg's existing resolution helpers.
 */
function resolveClassifierCredentials(modelString: string): {
  apiKey: string;
  baseUrl: string;
} {
  const { provider } = normalizeModelString(modelString);
  const apiKey = resolveProviderApiKey(provider);
  const baseUrl = resolveProviderBaseUrl(provider);
  return { apiKey, baseUrl };
}

/**
 * Calls the automode classifier model using Hernex's generateText with up to 5 retries.
 * Fails closed: any bad JSON, bad response, or request failure results in a block.
 * Provider credentials (apiKey, baseUrl) are resolved from environment variables in memory.
 */
export async function callAutomodeClassifier({
  model,
  prompt,
}: {
  model: string;
  prompt: string;
}): Promise<AutomodeClassifierResult> {
  const { apiKey, baseUrl } = resolveClassifierCredentials(model);

  let lastError: unknown = null;

  for (let attempt = 1; attempt <= AUTOMODE_MAX_RETRIES; attempt++) {
    try {
      const result = await generateText({
        model,
        apiKey,
        baseUrl,
        system: AUTOMODE_SYSTEM_PROMPT,
        messages: [{ role: "user", content: prompt }],
      });

      const text = result.text?.trim();

      if (!text) {
        lastError = "Empty classifier response";
        await new Promise((r) => setTimeout(r, 200 * attempt));
        continue;
      }

      return parseClassifierResponse(text);
    } catch (err) {
      lastError = err;
      await new Promise((r) => setTimeout(r, 200 * attempt));
    }
  }

  // Fail closed: after 5 failed attempts, block
  return {
    decision: "block",
    reason: `Classifier unavailable after ${AUTOMODE_MAX_RETRIES} retries (${String(lastError)}).`,
  };
}

/**
 * Strictly parses the classifier's JSON response.
 * Fails closed: any malformed output is treated as a block.
 */
export function parseClassifierResponse(text: string): AutomodeClassifierResult {
  try {
    const cleaned = text
      .replace(/```json\n?/g, "")
      .replace(/```\n?/g, "")
      .trim();

    const parsed = JSON.parse(cleaned);

    if (
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed.decision === "allow" || parsed.decision === "block") &&
      typeof parsed.reason === "string"
    ) {
      return parsed as AutomodeClassifierResult;
    }

    throw new Error("Missing decision or reason fields");
  } catch {
    return {
      decision: "block",
      reason: "Classifier returned unparseable response.",
    };
  }
}
