/**
 * @fileoverview Zod v4 schema definition for persistent user and project configuration.
 * @packageDocumentation
 */

import { z } from "zod";
import {
  defaultMaxRetries,
  defaultMaxTurns,
  defaultModelString,
  defaultTimeoutDuration,
  maxAllowedMaxRetries,
} from "../constants/index.js";

/**
 * Valid reasoning effort options supported across frontier reasoning models.
 */
export const reasoningEffortSchema = z.enum([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

/**
 * Type representing one of the allowed reasoning effort values.
 */
export type ReasoningEffort = z.infer<typeof reasoningEffortSchema>;

/**
 * Supported declarative tool permission modes.
 */
export const permissionModeSchema = z.enum([
  "default",
  "acceptEdits",
  "plan",
  "bypassPermissions",
  "auto",
]);

/**
 * Type representing one of the valid declarative permission mode strings.
 */
export type PermissionMode = z.infer<typeof permissionModeSchema>;

/**
 * Authoritative Zod schema for persisted configuration with a deterministic version 1 marker.
 */
export const settingsSchema = z.object({
  /** Schema layout format version, fixed to literal 1. */
  version: z.literal(1).default(1),
  /** Default model string formatted as provider/modelId or bare string. */
  model: z.string().default(defaultModelString),
  /** Default reasoning effort level for supported models. */
  effort: reasoningEffortSchema.optional(),
  /** Default tool execution permission mode. */
  permissionMode: permissionModeSchema.default("default"),
  /** List of pattern strings matching tools allowed to run without prompts. */
  allowedTools: z.array(z.string()).default([]),
  /** List of pattern strings matching tools explicitly denied from execution. */
  disallowedTools: z.array(z.string()).default([]),
  /** Default ceiling for agent turn iterations before terminating. */
  maxTurns: z.number().int().positive().default(defaultMaxTurns),
  /** Default wall-clock execution timeout in human-readable syntax. */
  timeout: z.string().default(defaultTimeoutDuration),
  /** Ordered list of fallback models tried left-to-right when primary fails. */
  fallbackModels: z.array(z.string()).default([]),
  /** Shared ceiling for both request transport and stream error retries. Default: 10, max: 15. */
  maxRetries: z.number().int().min(0).max(maxAllowedMaxRetries).default(defaultMaxRetries),
  /**
   * Whether to enable automatic post-edit LSP diagnostics injection.
   * When true and matching servers are configured (or default servers apply), tiered
   * diagnostics are injected via Hernex's `afterToolHook` after file edits and writes.
   * Can be overridden at runtime with the `--disable-lsp` CLI flag.
   * @default false
   */
  enableLsp: z.boolean().default(false),
  /** Model used by the automode classifier for bash/webFetch review. Null disables auto mode. */
  automodeModel: z.string().nullish().default(null),
  /**
   * Whether to render the agent text response as ANSI markdown to stdout.
   * When true, the full response is buffered and rendered once at end-of-run
   * (no streaming). Defaults to false.
   * @default false
   */
  markdown: z.boolean().default(false),
  /**
   * Whether to emit diagnostic tool activity and status to stderr.
   * Defaults to false.
   * @default false
   */
  verbose: z.boolean().default(false),
});

/**
 * Fully parsed and validated settings object representation.
 */
export type Settings = z.infer<typeof settingsSchema>;

/**
 * Partial settings object representing overrides or partial persisted states.
 */
export type PartialSettings = Partial<Settings>;
