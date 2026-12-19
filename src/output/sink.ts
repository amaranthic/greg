/**
 * @fileoverview Output sinks managing stream separation across text, json, and stream-json formats.
 * @packageDocumentation
 */

import type { AgentEvent, StepTokenUsage } from "@amaranthic/hernex";
import { installStreamJsonStdoutGuard, restoreStdoutGuard } from "./guard.js";
import { renderMarkdownToAnsi } from "../utils/markdown.js";

/**
 * Supported machine-readable stdout formatting options.
 */
export type OutputFormat = "text" | "json" | "stream-json";

/**
 * Record describing a tool execution attempt that was blocked by policy evaluation.
 */
export interface PermissionDenialRecord {
  /** Name of the tool whose execution was denied. */
  readonly tool: string;
  /** Normalized target pattern evaluated against permissions. */
  readonly target: string;
  /** Detailed reason explaining why execution was denied. */
  readonly reason: string;
  /** Epoch timestamp in milliseconds when the denial occurred. */
  readonly timestamp: number;
}

/**
 * Execution telemetry and lifecycle metrics passed to sinks upon turn finalization.
 */
export interface RunMetrics {
  /** Epoch timestamp in milliseconds when the run started. */
  readonly runStartedAt: number;
  /** Epoch timestamp in milliseconds when the first token or thought was emitted, if any. */
  readonly firstTokenAt?: number | undefined;
  /** Estimated or measured API duration in milliseconds. */
  readonly durationApiMs?: number | undefined;
  /** Number of executed or completed turns in this thread run. */
  readonly numTurns: number;
  /** Stop or finish reason for the turn (e.g. "completed", "maxSteps", "error"). */
  readonly stopReason: string;
  /** Consolidated token usage for the turn. */
  readonly totalUsage?: StepTokenUsage | undefined;
  /** List of recorded tool permission denials. */
  readonly permissionDenials: readonly PermissionDenialRecord[];
}

/**
 * Common configuration options for initializing an OutputSink.
 */
export interface OutputSinkOptions {
  /** Active format identifier. */
  readonly format: OutputFormat;
  /** Active thread identifier. */
  readonly threadId: string;
  /** Resolved model string. */
  readonly model: string;
  /** Target provider name. */
  readonly provider: string;
  /** Canonical workspace directory path. */
  readonly workingDirectory: string;
  /** Whether to render the agent text response as ANSI markdown to stdout. */
  readonly markdown?: boolean | undefined;
}

/**
 * Unified interface contract for stream event emitters.
 */
export interface OutputSink {
  /** Emits an initial execution handshake event if supported by the format. */
  emitInit(): void;
  /** Handles an event yielded by the Hernex turn loop stream. */
  emit(event: AgentEvent): void;
  /**
   * Finalizes stream output and writes closing payloads.
   *
   * @param exitCode - Final POSIX exit code.
   * @param metrics - Optional execution telemetry and timing metrics.
   * @returns Promise resolving when final writes flush.
   */
  finish(exitCode: number, metrics?: RunMetrics): Promise<void>;
}

/**
 * Text sink streaming token chunks directly to standard output.
 * When `markdown` is true, each message chunk is buffered and rendered as
 * ANSI-colored markdown as soon as its step/message ends (`toolCallProposed`,
 * `stepFinished`, `turnFinished`, or `finish`). If rendering a chunk fails,
 * the raw chunk text is emitted instead without failing the run.
 */
export class TextSink implements OutputSink {
  private hasEmittedText = false;
  private readonly markdown: boolean;
  private accumulatedText = "";

  public constructor(options?: OutputSinkOptions) {
    this.markdown = options?.markdown === true;
  }

  public emitInit(): void {
    // Text format emits no preamble to keep output pipe-friendly
  }

  public emit(event: AgentEvent): void {
    if (event.type === "tokenDelta") {
      if (this.markdown) {
        this.accumulatedText += event.text;
      } else {
        process.stdout.write(event.text);
        this.hasEmittedText = true;
      }
      return;
    }

    if (
      this.markdown &&
      (event.type === "toolCallProposed" ||
        event.type === "stepFinished" ||
        event.type === "turnFinished")
    ) {
      this.flushMarkdownBuffer();
    }
  }

  public async finish(_exitCode?: number, _metrics?: RunMetrics): Promise<void> {
    if (this.markdown) {
      this.flushMarkdownBuffer();
      return;
    }
    if (this.hasEmittedText) {
      process.stdout.write("\n");
    }
  }

  private flushMarkdownBuffer(): void {
    if (this.accumulatedText.length === 0) {
      return;
    }

    const rawChunk = this.accumulatedText;
    this.accumulatedText = "";

    let rendered: string;
    try {
      rendered = renderMarkdownToAnsi(rawChunk);
    } catch {
      rendered = rawChunk;
    }

    process.stdout.write(rendered + "\n");
    this.hasEmittedText = true;
  }
}

/**
 * JSON sink collecting turn events and emitting a single structured JSON object on termination.
 */
export class JsonSink implements OutputSink {
  private readonly options: OutputSinkOptions;
  private accumulatedText = "";
  private accumulatedThoughts = "";
  private finishReason = "unknown";
  private tokenUsage: StepTokenUsage | null = null;
  private readonly checkpoints: string[] = [];
  private fatalError: unknown = null;

  public constructor(options: OutputSinkOptions) {
    this.options = options;
    installStreamJsonStdoutGuard();
  }

  public emitInit(): void {
    // Json sink emits only on finish
  }

  public emit(event: AgentEvent): void {
    if (event.type === "tokenDelta") {
      this.accumulatedText += event.text;
    } else if (event.type === "thoughtDelta") {
      this.accumulatedThoughts += event.text;
    } else if (event.type === "turnFinished") {
      this.finishReason = event.finishReason;
      this.tokenUsage = event.totalUsage;
    } else if (event.type === "checkpointCreated") {
      this.checkpoints.push(event.checkpointId);
    } else if (event.type === "error" && event.isFatal) {
      this.fatalError = event.error;
    }
  }

  public async finish(exitCode: number, metrics?: RunMetrics): Promise<void> {
    restoreStdoutGuard();

    const durationMs = metrics ? Math.max(0, Date.now() - metrics.runStartedAt) : 0;
    const ttftMs =
      metrics?.firstTokenAt !== undefined && metrics.runStartedAt !== undefined
        ? Math.max(0, metrics.firstTokenAt - metrics.runStartedAt)
        : null;

    const resolvedFinishReason = metrics?.stopReason ?? this.finishReason;
    const resolvedUsage = metrics?.totalUsage ?? this.tokenUsage;
    const numTurns = metrics?.numTurns ?? 1;
    const permissionDenials = metrics?.permissionDenials ?? [];

    const payload = {
      type: "result",
      subtype: exitCode === 0 ? "success" : "error",
      result: this.accumulatedText,
      thoughts: this.accumulatedThoughts.length > 0 ? this.accumulatedThoughts : null,
      threadId: this.options.threadId,
      sessionId: this.options.threadId,
      model: this.options.model,
      provider: this.options.provider,
      finishReason: resolvedFinishReason,
      stopReason: resolvedFinishReason,
      durationMs,
      durationApiMs: metrics?.durationApiMs ?? durationMs,
      ttftMs,
      numTurns,
      usage: resolvedUsage,
      permissionDenials,
      checkpoints: this.checkpoints,
      exitCode,
      ...(this.fatalError ? { error: this.fatalError } : {}),
    };

    process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
  }
}

/**
 * StreamJson sink emitting line-delimited NDJSON events in real-time.
 */
export class StreamJsonSink implements OutputSink {
  private readonly options: OutputSinkOptions;
  private accumulatedText = "";
  private accumulatedThoughts = "";
  private finishReason = "unknown";
  private tokenUsage: StepTokenUsage | null = null;
  private readonly checkpoints: string[] = [];

  public constructor(options: OutputSinkOptions) {
    this.options = options;
    installStreamJsonStdoutGuard();
  }

  public emitInit(): void {
    this.writeNdjson({
      type: "init",
      threadId: this.options.threadId,
      sessionId: this.options.threadId,
      model: this.options.model,
      provider: this.options.provider,
      workingDirectory: this.options.workingDirectory,
    });
  }

  /**
   * Emits a real-time event when a tool permission is denied.
   *
   * @param record - Denial record details.
   */
  public emitPermissionDenial(record: PermissionDenialRecord): void {
    this.writeNdjson({
      type: "permissionDenied",
      tool: record.tool,
      target: record.target,
      reason: record.reason,
      timestamp: record.timestamp,
    });
  }

  public emit(event: AgentEvent): void {
    if (event.type === "tokenDelta") {
      this.accumulatedText += event.text;
      this.writeNdjson({ type: "tokenDelta", text: event.text });
    } else if (event.type === "thoughtDelta") {
      this.writeNdjson({ type: "thoughtDelta", text: event.text });
    } else if (event.type === "toolCallProposed") {
      this.writeNdjson({
        type: "toolCall",
        toolName: event.toolName,
        callId: event.callId,
        parameters: event.parameters,
      });
    } else if (event.type === "toolExecutionFinished") {
      this.writeNdjson({
        type: "toolResult",
        toolName: event.toolName,
        callId: event.callId,
        result: event.result,
        isError: event.isError,
        durationMs: event.durationMs,
      });
    } else if (event.type === "checkpointCreated") {
      this.checkpoints.push(event.checkpointId);
      this.writeNdjson({
        type: "checkpoint",
        checkpointId: event.checkpointId,
        sequence: event.sequence,
      });
    } else if (event.type === "turnFinished") {
      this.finishReason = event.finishReason;
      this.tokenUsage = event.totalUsage;
      this.writeNdjson({
        type: "done",
        finishReason: event.finishReason,
        usage: event.totalUsage,
      });
    } else if (event.type === "error") {
      this.writeNdjson({
        type: "error",
        message: event.error.message,
        origin: event.origin,
        isFatal: event.isFatal,
      });
    }
  }

  public async finish(exitCode: number, metrics?: RunMetrics): Promise<void> {
    const durationMs = metrics ? Math.max(0, Date.now() - metrics.runStartedAt) : 0;
    const ttftMs =
      metrics?.firstTokenAt !== undefined && metrics.runStartedAt !== undefined
        ? Math.max(0, metrics.firstTokenAt - metrics.runStartedAt)
        : null;

    const resolvedFinishReason = metrics?.stopReason ?? this.finishReason;
    const resolvedUsage = metrics?.totalUsage ?? this.tokenUsage;
    const numTurns = metrics?.numTurns ?? 1;
    const permissionDenials = metrics?.permissionDenials ?? [];

    this.writeNdjson({
      type: "result",
      subtype: exitCode === 0 ? "success" : "error",
      result: this.accumulatedText,
      threadId: this.options.threadId,
      sessionId: this.options.threadId,
      model: this.options.model,
      provider: this.options.provider,
      finishReason: resolvedFinishReason,
      stopReason: resolvedFinishReason,
      durationMs,
      durationApiMs: metrics?.durationApiMs ?? durationMs,
      ttftMs,
      numTurns,
      usage: resolvedUsage,
      permissionDenials,
      checkpoints: this.checkpoints,
      exitCode,
    });

    this.writeNdjson({
      type: "exit",
      exitCode,
    });
    restoreStdoutGuard();
  }

  private writeNdjson(record: Record<string, unknown>): void {
    process.stdout.write(JSON.stringify(record) + "\n");
  }
}

/**
 * Factory creating an authoritative OutputSink instance tailored to the requested format.
 *
 * @param options - Configuration options for the sink.
 * @returns Instantiated OutputSink.
 *
 * @example
 * ```typescript
 * const sink = createOutputSink({
 *   format: "stream-json",
 *   threadId: "session-01",
 *   model: "compatible/dummy",
 *   provider: "compatible",
 *   workingDirectory: process.cwd()
 * });
 * ```
 */
export function createOutputSink(options: OutputSinkOptions): OutputSink {
  switch (options.format) {
    case "json":
      return new JsonSink(options);
    case "stream-json":
      return new StreamJsonSink(options);
    case "text":
    default:
      return new TextSink(options);
  }
}
