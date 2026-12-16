/**
 * Claude configuration discovery service.
 * Checks for user-level and project-level Claude Code config files.
 * Extracted from apps/desktop/src/main/config.ts.
 */

import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import which from "which";

/** Summary of discovered Claude Code configuration. */
export interface ConfigSummary {
  has_user_config: boolean;
  has_project_config: boolean;
  has_user_claude_md: boolean;
  has_project_claude_md: boolean;
  cli_path: string;
  cli_available: boolean;
}

/** Discovers Claude Code configuration from user and project directories. */
export class ConfigService {
  /** Discover Claude Code configuration for a given workspace path. */
  async discover(workspacePath: string): Promise<ConfigSummary> {
    const home = NodeOS.homedir();
    const userConfigDir = NodePath.join(home, ".claude");
    const projectConfigDir = NodePath.join(workspacePath, ".claude");

    const cliPath = process.env.MCODE_CLAUDE_PATH || "claude";

    let cliAvailable = false;
    try {
      await which(cliPath);
      cliAvailable = true;
    } catch {
      // CLI not found on PATH
    }

    const exists = NodeUtil.promisify(NodeFS.exists);
    const hasProjectClaudeMd =
      await exists(NodePath.join(workspacePath, "CLAUDE.md")) ||
      await exists(NodePath.join(projectConfigDir, "CLAUDE.md"));

    return {
      has_user_config: await exists(userConfigDir),
      has_project_config: await exists(projectConfigDir),
      has_user_claude_md: await exists(NodePath.join(home, ".claude", "CLAUDE.md")),
      has_project_claude_md: hasProjectClaudeMd,
      cli_path: cliPath,
      cli_available: cliAvailable,
    };
  }
}
