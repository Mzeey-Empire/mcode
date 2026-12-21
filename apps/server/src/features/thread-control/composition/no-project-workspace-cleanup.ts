import { AttachmentService } from "../../attachments/storage/attachment-service.js";
import type { WorkspaceMoveService } from "../../projects/lifecycle/workspace-move-service.js";
import { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import { NoProjectWorkspaceSweep } from "../cleanup/no-project-workspace-sweep.js";

/** Build passive workspace cleanup after its move-retention owner is ready. */
export function createNoProjectWorkspaceCleanup(inputs: {
  workspaces: WorkspaceRepo;
  attachments: Pick<AttachmentService, "removeForThread">;
  mcodeDir: string;
  moves: Pick<WorkspaceMoveService, "cleanExpiredSources" | "protectsFolder">;
}) {
  return new NoProjectWorkspaceSweep(inputs.workspaces, inputs.attachments, inputs.mcodeDir, inputs.moves);
}
