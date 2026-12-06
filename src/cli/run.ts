/**
 * @fileoverview Main execution handler for root print-mode agent turns.
 * @packageDocumentation
 */

import { resolveRetryCount } from "@amaranthic/hernex";
import {
  defaultMaxRetries,
  defaultStdinPrompt,
  maxAllowedMaxRetries,
  maxThreadTitleLength,
} from "../constants/index.js";
import { executePrintRun, readPipedStdin } from "../core/index.js";
import type { OutputFormat } from "../output/index.js";
import { resolveExposedTools } from "../policy/index.js";
import { resolveEffectiveConfiguration, type CliOverrideOptions } from "../settings/index.js";
import { normalizeThreadTitle, writeToStderr } from "../utils/index.js";

/**
 * Parsed CLI arguments passed from the root command dispatcher.
 */
export interface RunCommandArgs {
  readonly prompt?: string | undefined;
  readonly print?: boolean | string | undefined;
  readonly inputFormat?: string | undefined;
  readonly outputFormat?: string | undefined;
  readonly model?: string | undefined;
  readonly fallbackModel?: string | string[] | undefined;
  readonly effort?: string | undefined;
  readonly maxTurns?: string | undefined;
  readonly maxRetries?: string | undefined;
  readonly timeout?: string | undefined;
  readonly jsonSchema?: string | undefined;
  readonly systemPrompt?: string | undefined;
  readonly appendSystemPrompt?: string | undefined;
  readonly permissionMode?: string | undefined;
  readonly allowedTools?: string | string[] | undefined;
  readonly disallowedTools?: string | string[] | undefined;
  readonly tools?: string | undefined;
  readonly dangerouslySkipPermissions?: boolean | undefined;
  readonly continue?: boolean | undefined;
  readonly resume?: string | undefined;
  readonly resumeSessionAt?: string | undefined;
  readonly noSessionPersistence?: boolean | undefined;
  readonly home?: string | undefined;
  readonly bare?: boolean | undefined;
  readonly verbose?: boolean | undefined;
  /**
   * When true, model thinking messages are output to stderr.
   * Requires `--verbose` to be enabled.
   */
  readonly includeThoughts?: boolean | undefined;
  readonly apiKey?: string | undefined;
  readonly baseUrl?: string | undefined;
  /**
   * When true, the LSP tool will not be registered for this run.
   * Forwarded from the `--disable-lsp` CLI flag and always wins over `enableLsp` in settings.
   */
  readonly disableLsp?: boolean | undefined;
  /** Model used by the automode classifier for bash/webFetch review. */
  readonly automodeModel?: string | undefined;
  /** Whether to render the agent text response as ANSI markdown to stdout. */
  readonly markdown?: boolean | undefined;
}

/**
 * Executes a print agent run from parsed command-line flags.
 *
 * @param args - Parsed command arguments.
 * @returns Promise resolving when execution finishes.
 */
export async function executeRunAction(args: RunCommandArgs): Promise<void> {
  let userPrompt = args.prompt?.trim();

  // If -p was passed with an inline prompt string, take it
  if (
    (!userPrompt || userPrompt.length === 0) &&
    typeof args.print === "string" &&
    args.print.trim().length > 0
  ) {
    userPrompt = args.print.trim();
  }

  // Attempt reading piped stdin if available
  let pipedStdin: string | undefined;
  try {
    pipedStdin = await readPipedStdin();
    if (pipedStdin) {
      pipedStdin = pipedStdin.trim();
    }
  } catch (stdinErr) {
    writeToStderr(`Error reading stdin: ${(stdinErr as Error).message}\n`);
    process.exit(1);
  }

  const hasUserPrompt = typeof userPrompt === "string" && userPrompt.length > 0;
  const hasPipedStdin = typeof pipedStdin === "string" && pipedStdin.length > 0;

  const rawInputFormat = (args.inputFormat ?? "text").toLowerCase();
  if (rawInputFormat !== "text" && rawInputFormat !== "stream-json") {
    writeToStderr(
      `Error: Invalid input format "${args.inputFormat}". Choices: "text", "stream-json".\n`,
    );
    process.exit(1);
  }

  const rawFormat = (args.outputFormat ?? "text").toLowerCase();
  const validFormats: OutputFormat[] = ["text", "json", "stream-json"];
  const outputFormat: OutputFormat = validFormats.includes(rawFormat as OutputFormat)
    ? (rawFormat as OutputFormat)
    : "text";

  if (rawInputFormat === "stream-json" && outputFormat !== "stream-json") {
    writeToStderr("Error: --input-format=stream-json requires output-format=stream-json.\n");
    process.exit(1);
  }

  if (args.includeThoughts && !args.verbose) {
    writeToStderr("Error: --include-thoughts requires --verbose to be enabled.\n");
    process.exit(1);
  }

  if (args.markdown && outputFormat !== "text") {
    writeToStderr("Error: --markdown requires --output-format text.\n");
    process.exit(1);
  }

  const isStreamJsonInput = rawInputFormat === "stream-json";
  if (!hasUserPrompt && !hasPipedStdin && !isStreamJsonInput) {
    writeToStderr(
      "Error: Input must be provided either as a prompt argument or through piped stdin.\n",
    );
    process.exit(1);
  }

  let effectivePrompt: string;
  let rawTitleSource: string;

  if (hasUserPrompt && hasPipedStdin) {
    // Both user prompt and stdin: prompt directive on top, stdin delineated below. Title is user prompt.
    effectivePrompt = `${userPrompt}\n\n---\nStandard Input:\n${pipedStdin}`;
    rawTitleSource = userPrompt!;
  } else if (hasUserPrompt) {
    // Only user prompt
    effectivePrompt = userPrompt!;
    rawTitleSource = userPrompt!;
  } else if (hasPipedStdin) {
    // Only stdin: sample prompt prepended, but title derived from normalized stdin text
    effectivePrompt = `${defaultStdinPrompt}\n\n---\nStandard Input:\n${pipedStdin}`;
    rawTitleSource = pipedStdin!;
  } else {
    effectivePrompt = "";
    rawTitleSource = "Stream JSON Session";
  }

  const derivedTitle = normalizeThreadTitle(rawTitleSource, maxThreadTitleLength);

  // Parse comma-separated list arguments respecting tool parentheses e.g. "Bash(ls *), writeFile(src/*)"
  const parseList = (val?: string | string[]): string[] | undefined => {
    if (!val) {
      return undefined;
    }
    if (Array.isArray(val)) {
      return val;
    }
    const items: string[] = [];
    let current = "";
    let depth = 0;

    for (let i = 0; i < val.length; i++) {
      const char = val[i];
      if (char === "(") {
        depth++;
        current += char;
      } else if (char === ")") {
        depth = Math.max(0, depth - 1);
        current += char;
      } else if (char === "," && depth === 0) {
        const trimmed = current.trim();
        if (trimmed.length > 0) {
          items.push(trimmed);
        }
        current = "";
      } else {
        current += char;
      }
    }

    const trailing = current.trim();
    if (trailing.length > 0) {
      items.push(trailing);
    }

    return items;
  };

  let parsedMaxTurns: number | undefined;
  if (args.maxTurns !== undefined) {
    const rawParsed = parseInt(args.maxTurns, 10);
    if (Number.isNaN(rawParsed) || rawParsed <= 0) {
      writeToStderr("Error: --max-turns must be a positive integer.\n");
      process.exit(1);
    }
    parsedMaxTurns = rawParsed;
  }

  let parsedResumeSessionAt: number | undefined;
  if (args.resumeSessionAt !== undefined) {
    const rawParsed = parseInt(args.resumeSessionAt, 10);
    if (Number.isNaN(rawParsed) || rawParsed < 0) {
      writeToStderr("Error: --resume-session-at must be a non-negative integer.\n");
      process.exit(1);
    }
    parsedResumeSessionAt = rawParsed;
  }

  let parsedMaxRetries: number | undefined;
  if (args.maxRetries !== undefined) {
    const rawParsed = parseInt(args.maxRetries, 10);
    if (Number.isNaN(rawParsed)) {
      writeToStderr("Error: --max-retries must be a valid integer.\n");
      process.exit(1);
    }
    parsedMaxRetries = resolveRetryCount(rawParsed, defaultMaxRetries, maxAllowedMaxRetries);
  }

  // Validate --tools filter eagerly before invoking execution engine
  if (args.tools !== undefined && args.tools.trim() !== "" && args.tools !== "default") {
    try {
      resolveExposedTools(args.tools, "default");
    } catch (toolsErr) {
      writeToStderr(`Error: ${(toolsErr as Error).message}\n`);
      process.exit(1);
    }
  }

  const overrides: CliOverrideOptions = {
    model: args.model,
    fallbackModels: parseList(args.fallbackModel),
    effort: args.effort as any,
    permissionMode: args.permissionMode as any,
    allowedTools: parseList(args.allowedTools),
    disallowedTools: parseList(args.disallowedTools),
    maxTurns: parsedMaxTurns,
    maxRetries: parsedMaxRetries,
    timeout: args.timeout,
    apiKey: args.apiKey,
    baseUrl: args.baseUrl,
    home: args.home,
    bare: args.bare,
    disableLsp: args.disableLsp,
    automodeModel: args.automodeModel ?? null,
    verbose: args.verbose,
    ...(args.markdown !== undefined ? { markdown: args.markdown } : {}),
  };

  let resolvedConfig;
  try {
    resolvedConfig = await resolveEffectiveConfiguration(overrides, process.cwd());
  } catch (configError) {
    writeToStderr(`Configuration error: ${(configError as Error).message}\n`);
    process.exit(1);
  }

  let parsedJsonSchema: Record<string, unknown> | undefined;
  if (args.jsonSchema !== undefined) {
    const trimmed = args.jsonSchema.trim();
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        writeToStderr("Error: --json-schema must be a JSON object\n");
        process.exit(1);
      }
      parsedJsonSchema = parsed as Record<string, unknown>;
    } catch (err) {
      writeToStderr(`Error: --json-schema is not valid JSON: ${(err as Error).message}\n`);
      process.exit(1);
    }
  }

  const exitCode = await executePrintRun({
    prompt: effectivePrompt,
    title: derivedTitle,
    configuration: resolvedConfig,
    inputFormat: rawInputFormat as "text" | "stream-json",
    outputFormat,
    resumeThreadId: args.resume,
    continueLatest: args.continue,
    resumeSessionAt: parsedResumeSessionAt,
    noSessionPersistence: args.noSessionPersistence,
    toolsFilter: args.tools,
    dangerouslySkipPermissions: args.dangerouslySkipPermissions,
    systemPrompt: args.systemPrompt,
    appendSystemPrompt: args.appendSystemPrompt,
    jsonSchema: parsedJsonSchema,
    includeThoughts: args.includeThoughts,
    bare: args.bare,
    disableLsp: args.disableLsp,
    markdown: resolvedConfig.markdown,
    verbose: resolvedConfig.verbose,
  });

  process.exit(exitCode);
}
