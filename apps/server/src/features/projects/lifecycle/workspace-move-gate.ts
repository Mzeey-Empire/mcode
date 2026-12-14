import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import { isWithinWorkspaceRoot } from "./workspace-path.js";

const held = new Map<string, string | null>();
const deleting = new Map<string, number>();
let moveGateRevision = 0;

/** Blocks new thread membership and fix claims until workspace deletion releases. */
export function beginWorkspaceDeletionBarrier(workspaceId: string): () => void {
  deleting.set(workspaceId, (deleting.get(workspaceId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (deleting.get(workspaceId) ?? 1) - 1;
    if (remaining === 0) deleting.delete(workspaceId);
    else deleting.set(workspaceId, remaining);
  };
}

/** Reports the process-wide workspace deletion admission barrier. */
export function isWorkspaceDeleting(workspaceId: string): boolean {
  return deleting.has(workspaceId);
}

/** Serializes moves, their recovery, and workspace deletion in this process. */
export function acquireWorkspaceMoveGate(workspaceId: string, sourcePath: string | null): (() => void) | null {
  if (held.has(workspaceId)) return null;
  held.set(workspaceId, sourcePath);
  moveGateRevision += 1;
  return () => { held.delete(workspaceId); };
}

/** Fence by workspace before the intent row reaches the writer. */
export function isWorkspaceMoving(workspaceId: string): boolean {
  return typeof held.get(workspaceId) === "string";
}

async function realPathOrMissing(path: string): Promise<string> {
  try {
    return await NodeFSPromises.realpath(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return NodePath.resolve(path);
    throw error;
  }
}

/** Compare terminal working folders using their real locations when they still exist. */
export async function isInsideMoveSource(source: string, cwd: string): Promise<boolean> {
  return isWithinWorkspaceRoot(await realPathOrMissing(source), await realPathOrMissing(cwd));
}

/** Refuse terminals in a moving workspace, including unfinished moves recorded on disk. */
export async function assertTerminalOutsideMove(cwd: string, recordedSources: readonly string[]): Promise<void> {
  let checkedRevision: number;
  // Path resolution yields, so a newly acquired move must be checked before admission.
  do {
    checkedRevision = moveGateRevision;
    for (const source of [...held.values(), ...recordedSources]) {
      if (source !== null && await isInsideMoveSource(source, cwd)) {
        throw new Error("The terminal's working folder is moving to a project");
      }
    }
  } while (checkedRevision !== moveGateRevision);
}
