/**
 * @fileoverview Authoritative barrel export for general utilities.
 * @packageDocumentation
 */

export { parseDurationMs, formatDuration, formatBytes, normalizeThreadTitle } from "./format.js";

export { defaultSystemPrompt } from "./Prompt.js";

export { writeToStdout, writeToStderr, gracefulExit } from "./process.js";

export {
  callAutomodeClassifier,
  buildClassifierPrompt,
  AUTOMODE_SYSTEM_PROMPT,
  type AutomodeClassifierResult,
} from "./automode.js";

export * from "./lsp.js";
