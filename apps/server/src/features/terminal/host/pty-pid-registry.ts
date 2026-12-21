import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";

/**
 * Describes a single PTY process entry persisted in the registry.
 */
export interface PtyPidEntry {
  readonly pid: number;
  readonly ptyId: string;
  readonly imageName: string;
  /** ISO 8601 timestamp of when the PTY was spawned. */
  readonly spawnedAt: string;
}

/**
 * Persists active PTY PIDs to a JSON file for crash recovery.
 *
 * On a clean shutdown, call `clear()` to remove the file. On a crash the file
 * survives and can be read on next startup via `loadStale()`, which returns all
 * entries and then removes the file so the next clean run starts fresh.
 *
 * Every disk operation runs through one queue in call order. Each write
 * snapshots the entries when it runs, so a write queued before `clear()` writes
 * the cleared state and the clear's removal still runs after it.
 */
export class PtyPidRegistry {
  private readonly entries: Map<string, PtyPidEntry>;
  private readonly filePath: string;
  private queue: Promise<void> = Promise.resolve();

  /**
   * Creates a new registry backed by a JSON file in `dataDir`.
   *
   * @param dataDir - Directory where `pty-pids.json` is written.
   */
  constructor(dataDir: string) {
    this.entries = new Map();
    this.filePath = NodePath.join(dataDir, "pty-pids.json");
  }

  /**
   * Registers a PTY process entry and resolves once the updated state is on disk.
   * If a pty with the same `ptyId` already exists, the entry is replaced.
   *
   * @param ptyId - Unique identifier for the PTY session.
   * @param pid - OS process ID of the shell.
   * @param imageName - Name of the spawned process image (e.g. "bash", "powershell.exe").
   */
  register(ptyId: string, pid: number, imageName: string): Promise<void> {
    this.entries.set(ptyId, {
      ptyId,
      pid,
      imageName,
      spawnedAt: new Date().toISOString(),
    });
    return this.enqueue(() => this.writeSnapshot());
  }

  /**
   * Removes a PTY entry and resolves once the updated state is on disk.
   * Still writes the snapshot when the `ptyId` is not registered.
   *
   * @param ptyId - Unique identifier for the PTY session to remove.
   */
  deregister(ptyId: string): Promise<void> {
    this.entries.delete(ptyId);
    return this.enqueue(() => this.writeSnapshot());
  }

  /**
   * Reads all stale entries left over from a previous (crashed) server run,
   * removes the backing file, and returns the entries.
   *
   * Returns an empty array if the file does not exist or contains invalid JSON.
   * Other read or removal failures reject.
   */
  loadStale(): Promise<PtyPidEntry[]> {
    return this.enqueue(async () => {
      let raw: string;
      try {
        raw = await NodeFSPromises.readFile(this.filePath, "utf-8");
      } catch (error) {
        if (isMissingFile(error)) return [];
        throw error;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        if (error instanceof SyntaxError) return [];
        throw error;
      }
      await NodeFSPromises.unlink(this.filePath);
      if (!Array.isArray(parsed)) return [];
      // Runtime shape guard: drop malformed entries rather than crashing the
      // reaper or passing garbage PIDs to process.kill.
      return parsed.filter(
        (e): e is PtyPidEntry =>
          e !== null &&
          typeof e === "object" &&
          typeof e.pid === "number" &&
          Number.isInteger(e.pid) &&
          e.pid > 0 &&
          typeof e.ptyId === "string" &&
          typeof e.imageName === "string" &&
          typeof e.spawnedAt === "string",
      );
    });
  }

  /**
   * Clears all in-memory entries and removes the backing file once every
   * earlier queued write has settled. Intended for clean shutdown. Safe to
   * call when the file does not exist.
   */
  clear(): Promise<void> {
    this.entries.clear();
    return this.enqueue(() => NodeFSPromises.rm(this.filePath, { force: true }));
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    // The caller receives the failure through `result`; the queue only needs
    // to know the operation finished so later operations still run in order.
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * Writes the current entries through a temporary file and a rename, so a
   * crash or failed write never leaves a partially written document.
   */
  private async writeSnapshot(): Promise<void> {
    const tmpPath = `${this.filePath}.tmp`;
    const data = JSON.stringify(Array.from(this.entries.values()), null, 2);
    await NodeFSPromises.writeFile(tmpPath, data, { encoding: "utf-8" });
    await NodeFSPromises.rename(tmpPath, this.filePath);
  }
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
