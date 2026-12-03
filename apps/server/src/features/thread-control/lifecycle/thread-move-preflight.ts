import type { ThreadMovePreflight } from "@mcode/contracts/ws/methods";
import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import { folderHasFiles } from "../../projects/files/folder-has-files.js";
import { suggestedNoProjectName } from "../../projects/lifecycle/no-project-folder-name.js";
import type { WorkspaceMoveStore } from "../../projects/persistence/workspace-move-store.js";
import type { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import { noProjectRetentionDeadline } from "../../projects/persistence/workspace-store.js";
import type { ThreadRepo } from "../persistence/thread-repo.js";
import { isOpenNoProjectThread } from "../persistence/thread-store.js";

/**
 * Answers what the move dialog shows before the user commits. The answer is display only: the move
 * itself rechecks every fact under its reservation, so a stale read can mislead the dialog but not the move.
 */
export class ThreadMovePreflightService {
  constructor(
    private readonly threads: Pick<ThreadRepo, "findById" | "listAllByWorkspace">,
    private readonly workspaces: Pick<WorkspaceRepo, "findById" | "listAll">,
    private readonly moves: Pick<WorkspaceMoveStore, "findLatestCreated">,
    private readonly now = () => new Date(),
  ) {}

  /** Read the old folder's state for an open No project thread, or null when the thread cannot move. */
  async read(threadId: string): Promise<ThreadMovePreflight | null> {
    const thread = this.threads.findById(threadId);
    const workspace = thread && this.workspaces.findById(thread.workspace_id);
    if (!isOpenNoProjectThread(thread, workspace ?? null) || !workspace) return null;
    const others = this.threads.listAllByWorkspace(workspace.id)
      .filter((candidate) => candidate.id !== threadId && candidate.deleted_at === null);
    return {
      hasFiles: await folderHasFiles(workspace.path),
      otherThreadsInFolder: { count: others.length, titles: others.map((candidate) => candidate.title) },
      deadline: noProjectRetentionDeadline(this.now().toISOString()),
      suggestedName: suggestedNoProjectName(NodePath.basename(workspace.path)),
      defaultLocation: await this.rememberedParent(),
    };
  }

  /**
   * The folder the latest created project sits in, so the next project lands beside it. Only the latest
   * is consulted: when it no longer fits, asking the user beats guessing from an older move. A parent
   * that is now a project, or inside one, would nest projects, so it is not offered.
   */
  private async rememberedParent(): Promise<string | undefined> {
    const latest = this.moves.findLatestCreated();
    if (!latest) return undefined;
    const parent = NodePath.dirname(latest.destinationPath);
    // A directory link can make the remembered path land inside a project.
    const canonicalParent = await NodeFSPromises.realpath(parent).catch(() => undefined);
    if (!canonicalParent) return undefined;
    const isFolder = await NodeFSPromises.stat(canonicalParent).then((stats) => stats.isDirectory(), () => false);
    if (!isFolder) return undefined;
    for (const workspace of this.workspaces.listAll()) {
      if (workspace.kind !== "project") continue;
      const canonicalProject = await NodeFSPromises.realpath(workspace.path).catch(() => undefined);
      if (canonicalProject && isSameOrInside(canonicalParent, canonicalProject)) return undefined;
    }
    return parent;
  }
}

/** Compares with the platform's own path rules, so Windows treats `C:\Code` and `c:\code` as one folder. */
function isSameOrInside(folder: string, root: string): boolean {
  const relative = NodePath.relative(root, folder);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${NodePath.sep}`) && !NodePath.isAbsolute(relative));
}
