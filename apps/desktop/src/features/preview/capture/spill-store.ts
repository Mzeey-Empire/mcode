/**
 * Browser capture spill file management: persist, prune, and release large
 * capture payloads stored under the Mcode app data directory.
 */

import * as NodeFSPromises from "node:fs/promises";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import { BrowserWindow, ipcMain } from "electron";
import { Data, Effect, Result } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { isBrowserCaptureSpillAppDataPath, type McodeBrowserCaptureV2 } from "@mcode/contracts/models/browser-preview";
import { getMcodeDir, spillWorkspaceDirSegment } from "@mcode/shared";

/** Delete spill files older than this under `browser-capture-spill/` in the Mcode app data dir. */
const SPILL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Minimum time between full-tree spill prune walks so capture stays off the hot path. */
const SPILL_PRUNE_MIN_INTERVAL_MS = 30 * 60 * 1000;

/** Debounce after the last spill write before attempting a prune pass. */
const SPILL_PRUNE_DEBOUNCE_MS = 30_000;

/** One delayed prune shortly after startup so old JSON is collected even without new captures. */
const SPILL_PRUNE_STARTUP_DELAY_MS = 120_000;

let spillPruneDebounceStop: (() => void) | null = null;
const spillPruneWork = new Set<{ stop: () => void }>();
let spillRunner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary };
let spillPruningStopped = false;
let lastGlobalSpillPruneAt = 0;

class CaptureSpillWriteFailed extends Data.TaggedError("CaptureSpillWriteFailed")<{ readonly cause: unknown }> {}

/**
 * Resolves a relative spill app-data path to its validated absolute filesystem path.
 * Returns null if the path is not a valid browser-capture-spill path or attempts traversal.
 */
function resolveValidatedSpillAbsolutePath(rel: string): string | null {
  if (!isBrowserCaptureSpillAppDataPath(rel)) return null;
  const segments = rel.split("/");
  if (segments.length !== 3 || segments[0] !== "browser-capture-spill") return null;
  const [, wsSeg, file] = segments;
  const base = NodePath.resolve(getMcodeDir(), "browser-capture-spill", wsSeg);
  const abs = NodePath.resolve(base, file);
  if (NodePath.normalize(NodePath.dirname(abs)) !== NodePath.normalize(base)) return null;
  return abs;
}

/**
 * Walks the spill root directory and deletes JSON files older than SPILL_MAX_AGE_MS.
 */
function pruneStaleBrowserCaptureSpills(rootDir: string): Effect.Effect<void> {
  return Effect.gen(function* () {
    const now = Date.now();
    const top = yield* Effect.tryPromise(() => NodeFSPromises.readdir(rootDir, { withFileTypes: true }));
    for (const ent of top) {
      if (!ent.isDirectory()) continue;
      const dir = NodePath.join(rootDir, ent.name);
      const files = yield* Effect.tryPromise(() => NodeFSPromises.readdir(dir));
      for (const name of files) {
        if (!name.endsWith(".json")) continue;
        const p = NodePath.join(dir, name);
        const st = yield* Effect.tryPromise(() => NodeFSPromises.stat(p));
        if (now - st.mtimeMs > SPILL_MAX_AGE_MS) {
          yield* Effect.tryPromise(() => NodeFSPromises.unlink(p)).pipe(Effect.catch(() => Effect.void));
        }
      }
    }
  }).pipe(Effect.catch(() => Effect.void)); // Missing directory or a concurrent file removal.
}

/**
 * Debounces and throttles global spill pruning so `persistBrowserCaptureSpill` does not scan
 * every workspace directory on every capture (noticeable on slow storage).
 */
function scheduleGlobalBrowserCaptureSpillPrune(): void {
  if (spillPruningStopped) return;
  spillPruneDebounceStop?.();
  const work = { stop: () => {} };
  work.stop = spillRunner.start(Effect.scoped(Effect.gen(function* () {
    yield* Effect.acquireRelease(Effect.sync(() => spillPruneWork.add(work)), () => Effect.sync(() => spillPruneWork.delete(work)));
    yield* Effect.sleep(SPILL_PRUNE_DEBOUNCE_MS);
    // A later write resets only the delay; an admitted prune keeps running until shutdown.
    spillPruneDebounceStop = null;
    const now = Date.now();
    if (now - lastGlobalSpillPruneAt < SPILL_PRUNE_MIN_INTERVAL_MS) return;
    lastGlobalSpillPruneAt = now;
    yield* pruneStaleBrowserCaptureSpills(NodePath.join(getMcodeDir(), "browser-capture-spill"));
  })));
  spillPruneDebounceStop = work.stop;
}

/**
 * Writes full redacted excerpts under the Mcode app data directory so production and dev use
 * ~/.mcode (production) or the checkout's `.dev` (development) rather than the project tree.
 */
export async function persistBrowserCaptureSpill(
  workspaceId: string,
  redacted: McodeBrowserCaptureV2,
): Promise<{ appDataPath: string; absolutePath: string } | null> {
  const result = await spillRunner.run(Effect.result(writeBrowserCaptureSpill(workspaceId, redacted)));
  return Result.getOrThrowWith(result, (error) => error.cause);
}

function writeBrowserCaptureSpill(
  workspaceId: string,
  redacted: McodeBrowserCaptureV2,
): Effect.Effect<{ appDataPath: string; absolutePath: string } | null, CaptureSpillWriteFailed> {
  return Effect.gen(function* () {
    const wid = workspaceId.trim();
    if (!wid) return null;
    const sub = spillWorkspaceDirSegment(wid);
    const id = NodeCrypto.randomUUID();
    const fileName = `${id}.json`;
    const spillRoot = NodePath.join(getMcodeDir(), "browser-capture-spill", sub);
    yield* Effect.tryPromise({
      try: () => NodeFSPromises.mkdir(spillRoot, { recursive: true }),
      catch: (cause) => new CaptureSpillWriteFailed({ cause }),
    });
    const fields: Record<string, string> = {};
    if (redacted.htmlExcerpt) fields.htmlExcerpt = redacted.htmlExcerpt;
    if (redacted.visibleTextExcerpt) fields.visibleTextExcerpt = redacted.visibleTextExcerpt;
    if (redacted.headingOutline) fields.headingOutline = redacted.headingOutline;
    if (redacted.interactiveOutlineExcerpt) {
      fields.interactiveOutlineExcerpt = redacted.interactiveOutlineExcerpt;
    }
    if (redacted.consoleTail) fields.consoleTail = redacted.consoleTail;
    const body = {
      schemaVersion: 1 as const,
      capturedAt: redacted.capturedAt,
      pageUrl: redacted.pageUrl,
      pageTitle: redacted.pageTitle,
      fields,
    };
    const absolutePath = NodePath.join(spillRoot, fileName);
    yield* Effect.tryPromise({
      try: (signal) => NodeFSPromises.writeFile(absolutePath, JSON.stringify(body), { encoding: "utf8", signal }),
      catch: (cause) => new CaptureSpillWriteFailed({ cause }),
    });
    scheduleGlobalBrowserCaptureSpillPrune();
    const appDataPath = `browser-capture-spill/${sub}/${fileName}`;
    return { appDataPath, absolutePath };
  });
}

/**
 * Registers the `preview:release-browser-capture-spill` IPC handler and schedules
 * the startup prune pass. Call once at app startup.
 */
export function registerSpillHandlers(runner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary }): () => void {
  spillRunner = runner;
  spillPruningStopped = false;
  ipcMain.handle("preview:release-browser-capture-spill", async (_event, relPaths: unknown) => {
    const win = BrowserWindow.fromWebContents(_event.sender);
    if (!win || win.isDestroyed()) return;
    const list = Array.isArray(relPaths) ? relPaths : [];
    for (const p of list) {
      if (typeof p !== "string") continue;
      const abs = resolveValidatedSpillAbsolutePath(p);
      if (abs) await runner.run(Effect.tryPromise(() => NodeFSPromises.unlink(abs)).pipe(Effect.catch(() => Effect.void)));
    }
  });

  return runner.start(Effect.scoped(Effect.gen(function* () {
    yield* Effect.acquireRelease(Effect.void, () => Effect.sync(() => {
      spillPruningStopped = true;
      for (const work of spillPruneWork) work.stop();
      spillPruneDebounceStop = null;
    }));
    yield* Effect.sleep(SPILL_PRUNE_STARTUP_DELAY_MS);
    lastGlobalSpillPruneAt = Date.now();
    yield* pruneStaleBrowserCaptureSpills(NodePath.join(getMcodeDir(), "browser-capture-spill"));
    yield* Effect.never;
  })));
}
