/**
 * @fileoverview Consolidated Language Server Protocol (LSP) configuration, schema,
 * default catalog, and atomic file persistence utilities.
 *
 * Provides full end-to-end management for language server configurations stored at
 * `<home-dir>/.greg/config/lsp.json` or `$GREG_HOME_DIR/config/lsp.json`, including
 * a curated default catalog for common language servers when no user overrides are configured.
 *
 * @packageDocumentation
 */

import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  LspDiagnosticSeverity,
  LspEngine,
  type LspDiagnostic,
  type LspServersConfig,
} from "@amaranthic/hernex";
import { z } from "zod";

/**
 * Regex pattern enforcing valid, non-wildcard file extensions.
 * Extensions must start with a dot and contain only alphanumeric characters or `+`.
 * Examples: `.ts`, `.tsx`, `.c++`, `.rs`
 */
const EXTENSION_PATTERN = /^\.[a-zA-Z0-9+]+$/;

/**
 * Zod schema defining and validating a single configured LSP server entry.
 *
 * Matches the underlying Hernex `LspServerConfig` specification.
 *
 * @example
 * ```typescript
 * const entry: LspServerEntry = {
 *   command: "typescript-language-server",
 *   args: ["--stdio"],
 *   extensions: [".ts", ".tsx", ".js", ".jsx"],
 *   languageId: "typescript",
 *   idleTimeoutMs: 300000,
 *   maxRestarts: 3,
 * };
 * ```
 */
export const lspServerEntrySchema = z.object({
  /**
   * Executable binary name or absolute path.
   * Must be resolvable on the system `PATH` or be an absolute path.
   */
  command: z.string().min(1, "LSP server command must not be empty"),

  /**
   * Optional command-line arguments passed to the binary.
   * Most servers require `["--stdio"]` to enable stdio transport.
   * @default []
   */
  args: z.array(z.string()).default([]),

  /**
   * Explicit file extensions this server handles.
   * Each extension must start with a dot.
   * Wildcards are not permitted.
   */
  extensions: z
    .array(
      z
        .string()
        .regex(
          EXTENSION_PATTERN,
          "Each extension must start with a dot and contain only alphanumeric characters (e.g. .ts, .py). Wildcards are not supported.",
        ),
    )
    .min(1, "At least one file extension must be specified"),

  /**
   * Optional extra environment variables injected into the subprocess environment.
   */
  env: z.record(z.string(), z.string()).optional(),

  /**
   * Optional LSP languageId override (e.g. "typescriptreact").
   * When omitted, Hernex derives it from the file extension.
   */
  languageId: z.string().min(1).optional(),

  /**
   * Milliseconds of inactivity before an idle server process is torn down.
   * Overrides the pool-level idle timeout for this specific server.
   */
  idleTimeoutMs: z.number().int().positive().optional(),

  /**
   * Maximum consecutive crash restart attempts before the circuit breaker trips.
   */
  maxRestarts: z.number().int().min(0).optional(),
});

/**
 * Inferred TypeScript type for a single validated LSP server configuration entry.
 */
export type LspServerEntry = z.infer<typeof lspServerEntrySchema>;

/**
 * Authoritative Zod schema for the top-level `lsp.json` configuration file.
 */
export const lspConfigSchema = z.object({
  /** Schema layout format version, fixed to literal 1. */
  version: z.literal(1).default(1),

  /**
   * Named map of LSP server entries.
   * Keys are user-chosen server identifiers (e.g. "typescript", "rust").
   */
  servers: z
    .record(z.string().min(1, "Server name must not be empty"), lspServerEntrySchema)
    .default({}),
});

/**
 * Fully parsed and validated representation of `lsp.json`.
 */
export type LspConfigFile = z.infer<typeof lspConfigSchema>;

/**
 * Curated catalog of standard language servers used as fallback when no servers
 * are configured in `lsp.json`.
 *
 * If the binary is not installed on the system PATH, the Hernex pool returns
 * a clean tool error without crashing the process.
 */
export const defaultLspServers: Readonly<Record<string, LspServerEntry>> = Object.freeze({
  typescript: {
    command: "typescript-language-server",
    args: ["--stdio"],
    extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"],
  },
  rust: {
    command: "rust-analyzer",
    args: [],
    extensions: [".rs"],
  },
  python: {
    command: "pyright-langserver",
    args: ["--stdio"],
    extensions: [".py", ".pyi"],
  },
  go: {
    command: "gopls",
    args: [],
    extensions: [".go"],
  },
  css: {
    command: "vscode-css-language-server",
    args: ["--stdio"],
    extensions: [".css", ".scss", ".less"],
  },
  html: {
    command: "vscode-html-language-server",
    args: ["--stdio"],
    extensions: [".html", ".htm"],
  },
  json: {
    command: "vscode-json-language-server",
    args: ["--stdio"],
    extensions: [".json", ".jsonc"],
  },
});

/**
 * Resolves the canonical file path to the LSP JSON config file within a designated home directory.
 *
 * @param homeDir - Designated home directory path (e.g. `~/.greg` or `$GREG_HOME_DIR`).
 * @returns Fully qualified file path to the LSP configuration file.
 *
 * @example
 * ```typescript
 * const configPath = getLspConfigFilePath("/home/user/.greg");
 * // => "/home/user/.greg/config/lsp.json"
 * ```
 */
export function getLspConfigFilePath(homeDir: string): string {
  return path.join(homeDir, "config", "lsp.json");
}

/**
 * Reads and validates the LSP configuration file from the specified home directory.
 * If the file does not exist, returns a default empty configuration.
 *
 * @param homeDir - Designated home directory path.
 * @returns A promise resolving to the validated LSP configuration object.
 *
 * @example
 * ```typescript
 * const config = await readLspConfig("/home/user/.greg");
 * console.log(Object.keys(config.servers));
 * ```
 */
export async function readLspConfig(homeDir: string): Promise<LspConfigFile> {
  const filePath = getLspConfigFilePath(homeDir);

  if (!existsSync(filePath)) {
    return lspConfigSchema.parse({});
  }

  try {
    const rawContent = await readFile(filePath, "utf-8");
    const parsedJson: unknown = JSON.parse(rawContent);
    return lspConfigSchema.parse(parsedJson);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read LSP configuration from "${filePath}": ${message}`);
  }
}

/**
 * Resolves the effective LSP configuration for agent execution.
 *
 * Reads user configurations from `lsp.json`. If no servers are configured,
 * it returns the configuration with `defaultLspServers` as the active catalog,
 * ensuring out-of-the-box language intelligence without manual setup overhead.
 *
 * @param homeDir - Designated home directory path.
 * @returns A promise resolving to the effective LSP configuration object.
 *
 * @example
 * ```typescript
 * const effective = await resolveEffectiveLspConfig("/home/user/.greg");
 * console.log(Object.keys(effective.servers)); // => ["typescript", "rust", ...]
 * ```
 */
export async function resolveEffectiveLspConfig(homeDir: string): Promise<LspConfigFile> {
  const config = await readLspConfig(homeDir);

  if (Object.keys(config.servers).length === 0) {
    return {
      version: config.version,
      servers: { ...defaultLspServers },
    };
  }

  return config;
}

/**
 * Atomically persists a validated LSP configuration object to disk under the specified home directory.
 * Follows the atomic write pattern: writes to a unique `.tmp` file, then renames to the target path.
 *
 * @param homeDir - Designated home directory path.
 * @param config - The LSP configuration object to persist.
 * @returns A promise that resolves when the file is safely persisted.
 *
 * @example
 * ```typescript
 * await writeLspConfig("/home/user/.greg", { version: 1, servers: {} });
 * ```
 */
export async function writeLspConfig(homeDir: string, config: LspConfigFile): Promise<void> {
  const validated = lspConfigSchema.parse(config);
  const targetPath = getLspConfigFilePath(homeDir);
  const targetDir = path.dirname(targetPath);

  await mkdir(targetDir, { recursive: true });

  const temporaryPath = path.join(
    targetDir,
    `.lsp.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
  );

  const payload = JSON.stringify(validated, null, 2) + "\n";
  await writeFile(temporaryPath, payload, "utf-8");
  await rename(temporaryPath, targetPath);
}

/**
 * Adds or overwrites a named LSP server entry in the configuration file.
 * If a server with the same name already exists, it is overwritten.
 *
 * @param homeDir - Designated home directory path.
 * @param name - User-chosen server name (e.g. `"typescript"`, `"rust"`).
 * @param entry - LSP server configuration entry to persist.
 * @returns A promise that resolves when the server has been persisted.
 *
 * @example
 * ```typescript
 * await addLspServer("/home/user/.greg", "typescript", {
 *   command: "typescript-language-server",
 *   args: ["--stdio"],
 *   extensions: [".ts", ".tsx"],
 * });
 * ```
 */
export async function addLspServer(
  homeDir: string,
  name: string,
  entry: LspServerEntry,
): Promise<void> {
  const current = await readLspConfig(homeDir);
  const updated: LspConfigFile = {
    ...current,
    servers: {
      ...current.servers,
      [name]: entry,
    },
  };
  await writeLspConfig(homeDir, updated);
}

/**
 * Removes a named LSP server entry from the configuration file.
 * Throws if the specified server name does not exist.
 *
 * @param homeDir - Designated home directory path.
 * @param name - Server name to remove.
 * @returns A promise that resolves when the server has been removed and config persisted.
 * @throws {Error} If no server with the given name is found.
 *
 * @example
 * ```typescript
 * await removeLspServer("/home/user/.greg", "typescript");
 * ```
 */
export async function removeLspServer(homeDir: string, name: string): Promise<void> {
  const current = await readLspConfig(homeDir);

  if (!Object.prototype.hasOwnProperty.call(current.servers, name)) {
    throw new Error(
      `LSP server "${name}" not found. Run \`greg lsp list\` to see configured servers.`,
    );
  }

  const updatedServers = { ...current.servers };
  delete updatedServers[name];

  const updated: LspConfigFile = {
    ...current,
    servers: updatedServers,
  };

  await writeLspConfig(homeDir, updated);
}

/**
 * Maximum number of diagnostics emitted for the active (highest-severity) tier.
 */
export const maxDiagnosticsPerTier = 10;

/**
 * Maximum number of preview diagnostics emitted from the next lower tier when a higher tier is active.
 */
export const maxNextTierPreview = 3;

/**
 * Options for constructing an {@link LspManager} instance.
 */
export interface LspManagerOptions {
  /** Named map of configured LSP server entries. */
  readonly servers: Readonly<Record<string, LspServerEntry>>;
  /** Workspace root directory (absolute path). */
  readonly workingDirectory: string;
  /** Default per-request timeout in milliseconds. */
  readonly timeoutMs?: number | undefined;
  /** Optional callback for non-fatal LSP warnings. */
  readonly onWarn?: ((message: string) => void) | undefined;
}

/**
 * Internal severity bucket descriptor used for tiered diagnostic formatting.
 */
interface DiagnosticTier {
  readonly label: string;
  readonly singular: string;
  readonly plural: string;
  readonly items: readonly LspDiagnostic[];
}

/**
 * Checks whether any configured LSP server handles the given file path's extension.
 * Comparison is case-insensitive.
 *
 * @param servers - Named map of LSP server entries.
 * @param filePath - File path to check.
 * @returns True if at least one server lists the file's extension.
 */
export function hasMatchingLspServer(
  servers: Readonly<Record<string, LspServerEntry>>,
  filePath: string,
): boolean {
  const ext = path.extname(filePath).toLowerCase();
  if (!ext) {
    return false;
  }

  for (const entry of Object.values(servers)) {
    if (entry.extensions.some((candidate) => candidate.toLowerCase() === ext)) {
      return true;
    }
  }

  return false;
}

/**
 * Converts Greg's `LspServerEntry` map to Hernex's `LspServersConfig` shape.
 */
function toHernexServersConfig(
  servers: Readonly<Record<string, LspServerEntry>>,
): LspServersConfig {
  return Object.fromEntries(
    Object.entries(servers).map(([serverName, serverEntry]) => [
      serverName,
      {
        command: serverEntry.command,
        args: serverEntry.args,
        extensions: serverEntry.extensions,
        ...(serverEntry.env ? { env: serverEntry.env } : {}),
        ...(serverEntry.languageId ? { languageId: serverEntry.languageId } : {}),
        ...(serverEntry.idleTimeoutMs ? { idleTimeoutMs: serverEntry.idleTimeoutMs } : {}),
        ...(serverEntry.maxRestarts !== undefined ? { maxRestarts: serverEntry.maxRestarts } : {}),
      },
    ]),
  );
}

/**
 * Formats a count with singular/plural noun.
 */
function formatCount(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/**
 * Formats a single LSP diagnostic as a compact one-line bullet.
 */
function formatDiagnosticLine(label: string, diagnostic: LspDiagnostic): string {
  const location = `${diagnostic.startLine}:${diagnostic.startCharacter}`;
  const tagParts: string[] = [];
  if (diagnostic.source) {
    tagParts.push(diagnostic.source);
  }
  if (diagnostic.code !== undefined && diagnostic.code !== "") {
    tagParts.push(String(diagnostic.code));
  }
  const tag = tagParts.length > 0 ? ` (${tagParts.join(" ")})` : "";
  const message = diagnostic.message.replace(/\s+/g, " ").trim();
  return `- ${label} ${location}${tag}: ${message}`;
}

/**
 * Formats raw LSP diagnostics using tiered severity precedence:
 * `Error` -> `Warning` -> `Info` -> `Hint`.
 *
 * Shows up to {@link maxDiagnosticsPerTier} (10) items from the highest non-empty
 * tier, plus up to {@link maxNextTierPreview} (3) items from the immediately
 * following non-empty tier, and appends a compact summary of any omitted counts.
 * Returns `undefined` when there are no diagnostics to report.
 *
 * @param displayPath - Workspace-relative (or display) path for the diagnostic header.
 * @param diagnostics - Raw diagnostics returned by `LspEngine.diagnosticsRaw()`.
 * @returns Compact structured text block, or `undefined` if clean.
 */
export function formatTieredDiagnostics(
  displayPath: string,
  diagnostics: readonly LspDiagnostic[],
): string | undefined {
  const errors: LspDiagnostic[] = [];
  const warnings: LspDiagnostic[] = [];
  const infos: LspDiagnostic[] = [];
  const hints: LspDiagnostic[] = [];

  for (const item of diagnostics) {
    if (item.severity === LspDiagnosticSeverity.Error) {
      errors.push(item);
    } else if (item.severity === LspDiagnosticSeverity.Warning) {
      warnings.push(item);
    } else if (item.severity === LspDiagnosticSeverity.Information) {
      infos.push(item);
    } else if (item.severity === LspDiagnosticSeverity.Hint) {
      hints.push(item);
    } else {
      infos.push(item);
    }
  }

  const tiers: readonly DiagnosticTier[] = [
    { label: "ERROR", singular: "error", plural: "errors", items: errors },
    { label: "WARN", singular: "warning", plural: "warnings", items: warnings },
    { label: "INFO", singular: "info", plural: "info", items: infos },
    { label: "HINT", singular: "hint", plural: "hints", items: hints },
  ];

  const nonEmptyTiers = tiers.filter((tier) => tier.items.length > 0);
  if (nonEmptyTiers.length === 0) {
    return undefined;
  }

  const headerCounts = nonEmptyTiers
    .map((tier) => formatCount(tier.items.length, tier.singular, tier.plural))
    .join(", ");

  const lines: string[] = [`[LSP diagnostics for ${displayPath} — ${headerCounts}]`];
  const remainingParts: string[] = [];

  for (let i = 0; i < nonEmptyTiers.length; i++) {
    const tier = nonEmptyTiers[i]!;
    const cap = i === 0 ? maxDiagnosticsPerTier : i === 1 ? maxNextTierPreview : 0;
    const shown = cap > 0 ? tier.items.slice(0, cap) : [];

    for (const diagnostic of shown) {
      lines.push(formatDiagnosticLine(tier.label, diagnostic));
    }

    const omitted = tier.items.length - shown.length;
    if (omitted > 0) {
      const noun = omitted === 1 ? tier.singular : tier.plural;
      remainingParts.push(shown.length > 0 ? `${omitted} more ${noun}` : `${omitted} ${noun}`);
    }
  }

  if (remainingParts.length > 0) {
    lines.push(`(...and ${remainingParts.join(", ")})`);
  }

  return lines.join("\n");
}

/**
 * Manages lazy `LspEngine` lifecycle, extension filtering, and tiered post-edit
 * diagnostic extraction for a single agent run.
 */
export class LspManager {
  private readonly servers: Readonly<Record<string, LspServerEntry>>;
  private readonly workingDirectory: string;
  private readonly timeoutMs: number | undefined;
  private readonly onWarn: ((message: string) => void) | undefined;
  private engine: LspEngine | undefined;
  private readonly warnedMessages = new Set<string>();

  constructor(options: LspManagerOptions) {
    this.servers = options.servers;
    this.workingDirectory = options.workingDirectory;
    this.timeoutMs = options.timeoutMs;
    this.onWarn = options.onWarn;
  }

  /**
   * Returns true if at least one configured server handles the file's extension.
   */
  public supportsFile(filePath: string): boolean {
    return hasMatchingLspServer(this.servers, filePath);
  }

  /**
   * Fetches and formats tiered diagnostics for an edited or created file.
   * Returns `undefined` when the extension has no matching server, when the file
   * has no diagnostics, or when the LSP server fails (errors are isolated).
   *
   * @param filePath - File path relative to `workingDirectory` or absolute path.
   * @returns Compact formatted diagnostics block, or `undefined`.
   */
  public async getPostEditDiagnostics(filePath: string): Promise<string | undefined> {
    if (!this.supportsFile(filePath)) {
      return undefined;
    }

    const absolutePath = path.resolve(this.workingDirectory, filePath);
    const relativePath = path.relative(this.workingDirectory, absolutePath);
    const displayPath =
      relativePath && !relativePath.startsWith("..") && !path.isAbsolute(relativePath)
        ? relativePath.replace(/\\/g, "/")
        : absolutePath.replace(/\\/g, "/");

    try {
      const engine = await this.ensureEngine();
      const result = await engine.diagnosticsRaw({ filePath: absolutePath });
      if (!result.ok) {
        this.emitWarnOnce(`[greg/lsp] Diagnostics failed for ${displayPath}: ${result.error}`);
        return undefined;
      }

      return formatTieredDiagnostics(displayPath, result.data);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.emitWarnOnce(`[greg/lsp] Diagnostics error for ${displayPath}: ${message}`);
      return undefined;
    }
  }

  /**
   * Shuts down the underlying `LspEngine` and releases all server processes.
   */
  public async dispose(): Promise<void> {
    if (!this.engine) {
      return;
    }
    const activeEngine = this.engine;
    this.engine = undefined;
    await activeEngine.shutdown();
  }

  private async ensureEngine(): Promise<LspEngine> {
    if (!this.engine) {
      this.engine = new LspEngine({
        servers: toHernexServersConfig(this.servers),
        workingDirectory: this.workingDirectory,
        ...(this.timeoutMs !== undefined ? { timeoutMs: this.timeoutMs } : {}),
      });
      await this.engine.initialize();
    }
    return this.engine;
  }

  private emitWarnOnce(message: string): void {
    if (this.warnedMessages.has(message) || !this.onWarn) {
      return;
    }
    this.warnedMessages.add(message);
    this.onWarn(message);
  }
}

/**
 * Factory helper to create an {@link LspManager}.
 */
export function createLspManager(options: LspManagerOptions): LspManager {
  return new LspManager(options);
}
