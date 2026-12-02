import { useState } from "react";
import { getTransport } from "@/transport";
import { useSidebarUiStore } from "../sidebar/sidebar-ui-store";
import { useWorkspaceStore } from "../state/workspaceStore";
import { describeException, describeRefusal, type ExistingMoveFailure } from "./move-failure-copy";
import type { MoveTarget } from "./useMoveTarget";

export interface ExistingMove {
  readonly moving: boolean;
  readonly failure: ExistingMoveFailure | null;
  /** The thread moved. The dialog says so, then closes itself. */
  readonly moved: boolean;
  /** The name of the project the last move went to. It outlives the project list's selection, which a failure that cannot be retried leaves. */
  readonly destination: string | null;
  /** Moves the thread into a project. Resolves to the failure, or null when the thread moved. */
  readonly move: (projectId: string, target: MoveTarget) => Promise<ExistingMoveFailure | null>;
  /** Forgets a failure, once the user changes what was attempted. */
  readonly clearFailure: () => void;
}

/** The thread's move into a project that already exists, from the request to the sidebar showing it there. */
export function useExistingMove(threadId: string): ExistingMove {
  const applyMoved = useWorkspaceStore((state) => state.applyThreadMovedToProject);
  const [moving, setMoving] = useState(false);
  const [moved, setMoved] = useState(false);
  const [failure, setFailure] = useState<ExistingMoveFailure | null>(null);
  const [destination, setDestination] = useState<string | null>(null);

  const move = async (projectId: string, target: MoveTarget): Promise<ExistingMoveFailure | null> => {
    const destinationName = useWorkspaceStore.getState().workspaces.find((workspace) => workspace.id === projectId)?.name ?? null;
    setDestination(destinationName);
    setMoving(true);
    setFailure(null);
    let failed: ExistingMoveFailure;
    try {
      const result = await getTransport().moveThreadToProject({ threadId, workspaceId: projectId, target });
      if (result.status === "moved") {
        applyMoved(result.thread);
        useSidebarUiStore.getState().expandProject(result.thread.workspace_id);
        setMoved(true);
        return null;
      }
      failed = describeRefusal(result, target.kind === "new-worktree", destinationName);
    } catch (error) {
      failed = describeException(error);
    }
    setFailure(failed);
    setMoving(false);
    return failed;
  };

  return { moving, moved, failure, destination, move, clearFailure: () => setFailure(null) };
}
