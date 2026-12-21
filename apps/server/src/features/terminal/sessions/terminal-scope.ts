import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import { TerminalScopeSchema, type TerminalScope } from "@mcode/contracts/models/terminal";

/** Dependencies that resolve a Terminal scope to its current checkout. */
export interface TerminalScopeResolverDependencies {
  readonly workspaces: { findById(id: string): { readonly id: string; readonly path: string } | null };
  readonly threads: {
    findById(id: string): {
      readonly id: string;
      readonly workspace_id: string;
      readonly mode: string;
      readonly worktree_path: string | null;
    } | null;
  };
  readonly resolveWorkingDir: (workspacePath: string, mode: string, worktreePath: string | null) => string;
  readonly validateWorkingDirectory?: (path: string) => Promise<boolean>;
}

/** Raised when a Terminal scope cannot resolve to an existing checkout. */
export class TerminalScopeResolutionError extends Error {
  constructor() {
    super("The Terminal scope is invalid");
    this.name = "TerminalScopeResolutionError";
  }
}

/**
 * Resolves a validated Terminal scope to the current workspace or Thread checkout.
 * The home scope has no checkout, so it is rejected here.
 */
export async function resolveTerminalScope(
  scope: TerminalScope,
  deps: TerminalScopeResolverDependencies,
): Promise<string> {
  const parsed = TerminalScopeSchema().parse(scope);
  if (parsed.kind === "home") throw new TerminalScopeResolutionError();
  const workspace = deps.workspaces.findById(parsed.workspaceId);
  if (!workspace) throw new TerminalScopeResolutionError();
  let cwd = workspace.path;
  if (parsed.kind === "thread") {
    const thread = deps.threads.findById(parsed.threadId);
    if (!thread || thread.workspace_id !== parsed.workspaceId) {
      throw new TerminalScopeResolutionError();
    }
    cwd = deps.resolveWorkingDir(workspace.path, thread.mode, thread.worktree_path);
  }
  const validate = deps.validateWorkingDirectory ?? isExistingAbsoluteDirectory;
  if (!await validate(cwd)) throw new TerminalScopeResolutionError();
  return cwd;
}

async function isExistingAbsoluteDirectory(path: string): Promise<boolean> {
  if (!NodePath.isAbsolute(path)) return false;
  try {
    return (await NodeFSPromises.stat(path)).isDirectory();
  } catch (error) {
    // Only an absent path is a refusal; any other stat failure reaches the caller so it is not reported as a missing checkout.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}
