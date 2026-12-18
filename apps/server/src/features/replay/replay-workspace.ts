import * as NodePath from "node:path";
import { REPLAY_WORKSPACE_ID } from "@mcode/contracts/models/replay";
import type { Workspace } from "@mcode/contracts/models/workspace";
import type { WorkspaceRepo } from "../projects/persistence/workspace-repo.js";

/** Same worktree root the replay driver and `agent-up` use for `.dev/`. */
function defaultReplayRoot(): string {
  return process.env.MCODE_WORKTREE_IDENTITY ?? process.cwd();
}

/** Startup hook: creates the Replays workspace only when the server runs in replay mode. */
export async function ensureReplayWorkspaceInReplayMode(mode: string | undefined, deps: { workspaceRepo: WorkspaceRepo }): Promise<void> {
  if (mode === "replay") await ensureReplayWorkspace(deps);
}

/**
 * Ensures the Replays workspace exists with its fixed id at <root>/.dev/replays/project.
 *
 * The web picker recognizes this workspace by id, so it must exist before the first play and
 * keep one identity across restarts. `agent-up` has already run `git init` at that path.
 */
export async function ensureReplayWorkspace(deps: { workspaceRepo: WorkspaceRepo }, root: string = defaultReplayRoot()): Promise<Workspace> {
  const { workspaceRepo } = deps;
  const existing = workspaceRepo.findById(REPLAY_WORKSPACE_ID);
  if (existing) return existing;
  const path = NodePath.resolve(root, ".dev/replays/project");
  const occupant = workspaceRepo.findByPath(path);
  if (occupant) {
    throw new Error(`Replay project ${path} is registered as workspace ${occupant.id}; start a fresh --replay run`);
  }
  return workspaceRepo.create("Replays", path, true, REPLAY_WORKSPACE_ID);
}
