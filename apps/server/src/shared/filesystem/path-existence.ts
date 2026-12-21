import * as NodeFSPromises from "node:fs/promises";

/**
 * Report whether a path is present without a synchronous filesystem call.
 *
 * Only a missing path (or a missing parent) reads as absent. Any other failure, such as a
 * permission error, propagates so a destructive prerequisite fails closed instead of reading
 * an unreadable path as free.
 */
export async function pathExists(path: string): Promise<boolean> {
  try {
    await NodeFSPromises.access(path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}
