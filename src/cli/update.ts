/**
 * @fileoverview Update subcommand delegating to the official installer.sh from GitHub.
 * @packageDocumentation
 */

import { Command } from "commander";
import { gregGitHubRepo } from "../constants/index.js";
import { writeToStderr } from "../utils/index.js";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** Options accepted by the update command. */
export interface UpdateCommandOptions {
  /** Check installed version against latest release without installing. */
  readonly check?: boolean | undefined;
  /** Download binary to current directory only (no moving, no PATH changes). */
  readonly bare?: boolean | undefined;
  /** Specific target version to install (e.g. 0.1.10). */
  readonly version?: string | undefined;
  /** Install from a local binary path instead of downloading. */
  readonly binary?: string | undefined;
  /** Do not modify shell config files (.zshrc, .bashrc, etc.). */
  readonly noModifyPath?: boolean | undefined;
}

/**
 * Executes the `update` subcommand by fetching the official installer.sh from
 * the Greg GitHub repository and running it with bash, forwarding the relevant
 * flags. This delegates version detection, platform resolution, downloading,
 * binary replacement, and PATH management to the authoritative installer.
 *
 * @param options - Parsed command options.
 */
export async function executeUpdateAction(options: UpdateCommandOptions): Promise<void> {
  const installerUrl = `https://raw.githubusercontent.com/${gregGitHubRepo}/main/installer/install.sh`;

  writeToStderr(`Fetching installer from ${installerUrl}...\n`);

  let installerScript: string;
  try {
    const res = await fetch(installerUrl);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    installerScript = await res.text();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    writeToStderr(`Error: Failed to fetch installer: ${message}\n`);
    process.exit(1);
  }

  // Build the argument list to forward to installer.sh, mirroring its flags.
  const forwardArgs: string[] = [];
  if (options.check) forwardArgs.push("-c");
  if (options.bare) forwardArgs.push("-b");
  if (options.version) forwardArgs.push("-v", options.version);
  if (options.binary) forwardArgs.push("--binary", options.binary);
  if (options.noModifyPath) forwardArgs.push("--no-modify-path");

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "greg-update-"));
  const installerPath = path.join(tmpDir, "install.sh");

  try {
    await writeFile(installerPath, installerScript);
    await chmod(installerPath, 0o755);

    const proc = Bun.spawn(["bash", installerPath, ...forwardArgs], {
      stdout: "inherit",
      stderr: "inherit",
    });

    const exitCode = await proc.exited;
    if (exitCode !== 0) {
      process.exit(exitCode);
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Creates the commander Command for the `update` subcommand.
 *
 * @returns Configured commander Command instance for `update`.
 */
export function createUpdateCommand(): Command {
  return new Command("update")
    .description("Update greg using the official installer.sh from GitHub")
    .option("-c, --check", "Check installed version against latest release without installing")
    .option("-b, --bare", "Download binary to current directory only (no moving, no PATH changes)")
    .option("-v, --version <version>", "Specific version to install (e.g. 0.1.10)")
    .option("--binary <path>", "Install from a local binary instead of downloading")
    .option("--no-modify-path", "Don't modify shell config files (.zshrc, .bashrc, etc.)")
    .action(async (options: UpdateCommandOptions) => {
      await executeUpdateAction(options);
    });
}
