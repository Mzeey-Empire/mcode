/**
 * Filesystem browser for the project-selector folder picker.
 * Resolves paths, walks up to the nearest existing ancestor, and returns
 * a capped list of directory entries for display in the UI.
 */

import { Data, Effect, Result } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import type { FilesystemBrowseResult } from "@mcode/contracts/ws/methods";
import * as NodeFSPromises from "node:fs/promises";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import { isTooBroadFolder } from "./workspace-path.js";

/** Maximum number of directory entries returned in a single browse response. */
const MAX_ENTRIES = 500;

/** Cache window for the drive list — long enough that fast typing on `/` is free,
 * short enough that newly-mounted drives surface within a couple of keystrokes. */
const DRIVES_CACHE_TTL_MS = 5_000;

let cachedDrives: { name: string; isDir: boolean }[] | null = null;
let cachedDrivesAt = 0;
let pendingDrives: Promise<{ name: string; isDir: boolean }[]> | null = null;

type BrowseTarget = {
  path: string;
  isDirectory: boolean;
  requestedPath: FilesystemBrowseResult["requestedPath"];
};

/** Browser failure retaining the filesystem error exposed to Promise callers. */
export class FilesystemBrowserError extends Data.TaggedError("FilesystemBrowserError")<{
  readonly cause: unknown;
}> {}

function browsePromise<A>(operation: () => Promise<A>) {
  return Effect.tryPromise({ try: operation, catch: (cause) => new FilesystemBrowserError({ cause }) });
}

/**
 * Probe `A:\` through `Z:\` and return the ones that exist.
 * Result is cached for {@link DRIVES_CACHE_TTL_MS} so rapid keystrokes don't
 * fan out into 26 stat calls per character. Requests that arrive while a probe
 * pass is running share it, because awaiting the probes opens a window in which
 * the cache is still empty.
 */
function listWindowsDrives(): Promise<{ name: string; isDir: boolean }[]> {
  if (cachedDrives && Date.now() - cachedDrivesAt < DRIVES_CACHE_TTL_MS) {
    return Promise.resolve(cachedDrives);
  }
  pendingDrives ??= probeWindowsDrives().finally(() => {
    pendingDrives = null;
  });
  return pendingDrives;
}

async function probeWindowsDrives(): Promise<{ name: string; isDir: boolean }[]> {
  const startedAt = Date.now();
  const drives: { name: string; isDir: boolean }[] = [];
  for (let code = "A".charCodeAt(0); code <= "Z".charCodeAt(0); code++) {
    const letter = String.fromCharCode(code);
    const root = `${letter}:\\`;
    const exists = await new Promise<boolean>((resolve) => NodeFS.exists(root, resolve));
    if (exists) {
      drives.push({ name: root, isDir: true });
    }
  }
  cachedDrives = drives;
  cachedDrivesAt = startedAt;
  return drives;
}

/** Browses the host filesystem for the project-selector palette's folder picker. */
export class FilesystemBrowser {
  constructor(
    private readonly effectRunner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {}

  /**
   * List entries at the given path (or its nearest existing ancestor).
   *
   * Special cases:
   * - `~` and `~/...` are expanded to the user's home directory.
   * - `/` on Windows returns the list of available drives.
   * - `/` on POSIX returns the root directory listing.
   *
   * Returns at most 500 entries. Directories sort before files; both groups are sorted alphabetically.
   */
  async browse(input: string): Promise<FilesystemBrowseResult> {
    const result = await this.effectRunner.run(Effect.result(this.browseEffect(input)));
    if (Result.isFailure(result)) throw result.failure.cause;
    return result.success;
  }

  /** Browse in the caller's fiber without changing path resolution or drive caching. */
  browseEffect(input: string): Effect.Effect<FilesystemBrowseResult, FilesystemBrowserError> {
    return browsePromise(async () => {
      if (isWindowsDrivePicker(input)) return windowsDrivePickerResponse();

      const target = await resolveBrowseTarget(input);
      if (!target) return windowsDrivePickerResponse();
      const dir = target.isDirectory ? target.path : NodePath.dirname(target.path);

      const dirents = await NodeFSPromises.readdir(dir, { withFileTypes: true });
      const entries = dirents
        .map((d) => ({ name: d.name, isDir: d.isDirectory() }))
        .sort((a, b) => {
          // Directories before files; ties broken alphabetically.
          if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
          return a.name.localeCompare(b.name);
        })
        .slice(0, MAX_ENTRIES);

      const parentDir = NodePath.dirname(dir);
      return {
        path: dir,
        parent: parentDir === dir ? null : parentDir,
        entries,
        requestedPath: target.requestedPath,
        isTooBroad: await isTooBroadFolder(await NodeFSPromises.realpath(dir)),
      };
    });
  }
}

function isWindowsDrivePicker(input: string): boolean {
  return input === "/" && NodeOS.platform() === "win32";
}

async function windowsDrivePickerResponse(): Promise<FilesystemBrowseResult> {
  return {
    path: "/",
    parent: null,
    entries: await listWindowsDrives(),
    requestedPath: "missing",
    isTooBroad: true,
  };
}

function resolveBrowsePath(input: string): string {
  return NodePath.resolve(input.replace(/^~(?=$|[\\/])/, NodeOS.homedir()));
}

async function resolveBrowseTarget(input: string): Promise<BrowseTarget | null> {
  let path = resolveBrowsePath(input);
  let resolvedToAncestor = false;

  for (let attempts = 0; attempts < 50; attempts += 1) {
    try {
      const details = await NodeFSPromises.stat(path);
      return {
        path,
        isDirectory: details.isDirectory(),
        requestedPath: resolvedToAncestor ? "missing" : details.isDirectory() ? "folder" : "file",
      };
    } catch {
      resolvedToAncestor = true;
      const parent = NodePath.dirname(path);
      if (parent === path) break;
      path = parent;
    }
  }

  return resolveFallbackBrowseTarget();
}

async function resolveFallbackBrowseTarget(): Promise<BrowseTarget | null> {
  if (NodeOS.platform() === "win32") return null;
  const details = await NodeFSPromises.stat("/");
  return { path: "/", isDirectory: details.isDirectory(), requestedPath: "missing" };
}
