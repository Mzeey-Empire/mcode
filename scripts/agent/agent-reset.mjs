#!/usr/bin/env bun
/**
 * Empties the disposable agent runtime database after stopping runtime processes.
 */
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { agentDown } from "./agent-down.mjs";
import { agentUp } from "./agent-up.mjs";
import { refreshRuntimeDatabase } from "./agent-setup.mjs";
import { readPortsFile, resolveRepoRoot } from "./runtime-contract.mjs";

/**
 * Stops the runtime, replaces its local database with an empty one, and restarts it.
 *
 * @param {string} [repoRoot]
 * @param {{ mode?: "web" | "desktop" | "server", down?: typeof agentDown, up?: typeof agentUp, refreshDatabase?: typeof refreshRuntimeDatabase }} [options]
 * @returns {Promise<void>}
 */
export async function agentReset(repoRoot = resolveRepoRoot(), options = {}) {
  const down = options.down ?? agentDown;
  const up = options.up ?? agentUp;
  const refreshDatabase = options.refreshDatabase ?? refreshRuntimeDatabase;
  const mode = options.mode ?? readResetMode(repoRoot);
  const result = await down(repoRoot);
  if (!result.complete) {
    throw new Error("The runtime did not stop cleanly; resolve the processes named above, then run agent:down again.");
  }
  refreshDatabase(repoRoot);
  await up(repoRoot, { mode });
}

function readResetMode(repoRoot) {
  try {
    return readPortsFile(repoRoot)?.mode ?? "web";
  } catch {
    return "web";
  }
}

/** Parses an optional reset mode and the existing positional repository root. */
export function parseAgentResetArgs(args) {
  const modes = { "--desktop": "desktop", "--web": "web", "--server": "server" };
  const options = {};
  for (const arg of args) {
    if (Object.hasOwn(modes, arg)) {
      if (options.mode) throw new Error("Choose one reset mode: --desktop, --web or --server.");
      options.mode = modes[arg];
    } else if (arg.startsWith("--") || options.repoRoot) {
      throw new Error(`Unknown reset argument '${arg}'.`);
    } else {
      options.repoRoot = NodePath.resolve(arg);
    }
  }
  return options;
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  const { repoRoot = resolveRepoRoot(), ...options } = parseAgentResetArgs(process.argv.slice(2));
  await agentReset(repoRoot, options);
}
