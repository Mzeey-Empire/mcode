import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import { getMcodeDir } from "@mcode/shared";
import { normalizePathForComparisonAsync } from "../../../shared/filesystem/path-identity.js";

/** Resolve the base directory for one repository's Mcode-managed worktrees. */
export function getManagedWorktreeBaseDir(repoPath: string): string {
  return NodePath.join(getMcodeDir(), "worktrees", managedWorktreeSlug(repoPath));
}

/** Resolve and create the base directory for one repository's managed worktrees. */
export async function ensureManagedWorktreeBaseDir(repoPath: string): Promise<string> {
  const directory = getManagedWorktreeBaseDir(repoPath);
  await NodeFSPromises.mkdir(directory, { recursive: true });
  return directory;
}

/** Return whether a candidate path stays within a base path after normalization. */
export async function isPathWithin(
  basePath: string,
  candidatePath: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  const [base, candidate] = await Promise.all([
    normalizePathForComparisonAsync(basePath, platform),
    normalizePathForComparisonAsync(candidatePath, platform),
  ]);
  const relativePath = NodePath.relative(base, candidate);
  return relativePath === "" || (!relativePath.startsWith("..") && !NodePath.isAbsolute(relativePath));
}

function managedWorktreeSlug(repoPath: string): string {
  return NodePath.basename(repoPath).toLowerCase().replace(/[^a-z0-9-]/g, "-");
}
