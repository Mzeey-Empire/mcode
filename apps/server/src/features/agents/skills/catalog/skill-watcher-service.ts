/**
 * Watches the shared non-Codex filesystem catalog used by Claude, Cursor, and
 * Copilot, then invalidates `SkillService` and broadcasts the affected providers.
 *
 * Watchers and their trailing debounce share the agent-feature resource scope.
 */

import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Effect } from "effect";
import { AgentFeatureResources } from "../../composition/agent-feature-effects.js";
import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import { logger } from "@mcode/shared";
import { broadcast } from "../../../../application/transport/push.js";
import { SkillService, copilotUserAgentsDir } from "./skill-service.js";

const DEBOUNCE_MS = 200;

/**
 * Optional skill roots may be absent or unreadable on any machine, and the
 * previous synchronous probe skipped both. Other failures such as EIO still
 * reject `watch()` so a real filesystem fault is not mistaken for a missing
 * directory; startup and parent events log them per root instead.
 */
const UNAVAILABLE_CODES = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM"]);

/** Owns filesystem watchers and pending probes for the shared skill catalog. */
export class SkillWatcherService {
  private readonly watchers: Array<() => void> = [];
  // Tracks which dirs already have a live watcher so repeated `watch(dir)`
  // calls (e.g. start() running twice across a stopAll(), or future code
  // paths that add overlapping roots) don't register duplicate FSWatchers
  // and fire the debounce timer twice per change.
  private readonly watchedDirs = new Set<string>();
  // Roots we want watched. Stored on the instance so the parent-dir watch
  // can re-attempt registration when one of them is created post-startup.
  private dynamicRoots: string[] = [];
  private cancelDebounce: (() => void) | null = null;
  // Tracks whether start() has run, separately from watcher count: a fresh
  // install with no `~/.claude/{skills,commands,plugins}` directories would
  // otherwise leave `watchers.length === 0`, defeating the idempotency guard.
  private started = false;
  private generation = 0;
  private parentChanges: Promise<void> = Promise.resolve();
  // Parent-directory events re-probe every unwatched root, so a failing root
  // would otherwise log on each unrelated change under the parent.
  private readonly skipWarned = new Set<string>();

  /** Fires after SkillService.invalidate() inside the debounced watcher (optional). */
  private debouncedListener?: () => void;

  constructor(
    private readonly skills: SkillService,
    private readonly resources: typeof AgentFeatureResources.Service = AgentFeatureResources.make(),
    private readonly runner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {
    // The synchronous facade finalizer stops watchers; disposal also drains queued probes.
    this.resources.onDispose(this.runner, Effect.promise(() => this.parentChanges));
  }

  /**
   * Registers a callback invoked once per debounced filesystem burst after the
   * skill catalogue cache resets. Providers (e.g. Cursor ACP sticky prompts)
   * use this to reshuffle deterministic instruction hashing.
   */
  registerDebouncedInvalidateListener(listener: () => void): void {
    this.debouncedListener = listener;
  }

  /**
   * Begin watching roots used by the shared non-Codex filesystem catalog.
   * Idempotent: subsequent calls are no-ops until `stopAll()` resets state.
   *
   * Also watches provider parent directories so roots that do not exist at
   * startup get registered
   * automatically when the directory is created later.
   *
   * @param overrides Optional path overrides for testing. Production callers
   *   should call `start()` with no arguments.
   */
  async start(overrides?: { parentDirs?: string[]; roots?: string[] }): Promise<void> {
    if (this.resources.closed) return;
    if (this.started) {
      logger.debug("SkillWatcherService: start() ignored, already started", {
        watcherCount: this.watchers.length,
      });
      return;
    }
    this.started = true;
    const generation = this.generation;
    const home = NodeOS.homedir();
    const claudeDir = NodePath.join(home, ".claude");
    const cursorDir = NodePath.join(home, ".cursor");

    const parentDirs =
      overrides?.parentDirs ?? [claudeDir, cursorDir];
    const roots = overrides?.roots ?? [
      // Claude roots
      NodePath.join(claudeDir, "skills"),
      NodePath.join(claudeDir, "commands"),
      NodePath.join(claudeDir, "plugins"),
      NodePath.join(claudeDir, ".agents", "skills"),
      // Copilot user-level agents
      copilotUserAgentsDir(),
      // Cursor CLI roots (skills/commands/plugins mirror Claude-style layout)
      NodePath.join(cursorDir, "skills"),
      NodePath.join(cursorDir, "commands"),
      NodePath.join(cursorDir, "plugins"),
    ];

    this.dynamicRoots = roots;
    await this.registerAll(parentDirs, roots, generation);
  }

  private async registerAll(parentDirs: string[], roots: string[], generation: number): Promise<void> {
    for (const parentDir of parentDirs) {
      if (generation !== this.generation) return;
      await this.registerOptional(parentDir, (dir) => this.watchParent(dir));
    }
    for (const root of roots) {
      if (generation !== this.generation) return;
      await this.registerOptional(root, (dir) => this.watch(dir));
    }
  }

  /**
   * Every root is optional and `start()` runs before the server listens, so a
   * probe fault in one root is logged and the remaining roots still register.
   */
  private async registerOptional(dir: string, register: (dir: string) => Promise<void>): Promise<void> {
    try {
      await register(dir);
    } catch (err) {
      this.warnSkipped(dir, err);
    }
  }

  private warnSkipped(dir: string, err: unknown): void {
    if (this.skipWarned.has(dir)) return;
    this.skipWarned.add(dir);
    logger.warn("SkillWatcherService: skip dir after probe failure", {
      dir,
      code: (err as NodeJS.ErrnoException).code,
      message: err instanceof Error ? err.message : String(err),
    });
  }

  private directoryExists(dir: string): Promise<boolean> {
    return this.resources.run(this.runner, Effect.tryPromise({
      try: async () => {
        try {
          await NodeFSPromises.access(dir);
          return true;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === undefined || !UNAVAILABLE_CODES.has(code)) throw err;
          if (code === "EACCES" || code === "EPERM") this.warnSkipped(dir, err);
          return false;
        }
      },
      catch: (cause) => cause,
    })).catch((err: unknown) => {
      // Scope disposal interrupts probes without a filesystem fault to report.
      if (this.resources.closed) return false;
      throw err;
    });
  }

  /**
   * Watch the parent dir non-recursively so creation of any of `dynamicRoots`
   * post-startup triggers a (re-)registration. Recursive watching here would
   * fire on every plugin file write — far too noisy. Non-recursive sees only
   * direct children of the parent, which is exactly the granularity we need.
   */
  private async watchParent(parentDir: string): Promise<void> {
    const generation = this.generation;
    if (!(await this.directoryExists(parentDir))) {
      logger.debug("SkillWatcherService: parent dir missing, dynamic-root detection disabled", {
        parentDir,
      });
      return;
    }
    if (generation !== this.generation || this.watchedDirs.has(parentDir)) return;
    this.acquireWatcher(parentDir, false, () => {
      this.parentChanges = this.parentChanges
        .then(() => this.onParentChange(parentDir, generation))
        .catch((err: unknown) => {
          logger.warn("SkillWatcherService: parent probe failed", {
            parentDir,
            message: err instanceof Error ? err.message : String(err),
          });
        });
    });
  }

  /**
   * Re-attempt registration of any dynamic root that's not currently watched
   * (it may have just been created), then trigger the normal debounced
   * invalidate. `watch()` is dedup'd and skips missing dirs, so this is safe
   * to invoke on every parent-dir event.
   */
  private async onParentChange(parentDir: string, generation: number): Promise<void> {
    for (const root of this.dynamicRoots) {
      if (generation !== this.generation) return;
      if (!this.watchedDirs.has(root)) await this.registerOptional(root, (dir) => this.watch(dir));
    }
    if (generation === this.generation) this.onChange(parentDir);
  }

  /** Begin watching one directory. No-op when the path is missing or already watched. */
  async watch(dir: string): Promise<void> {
    if (this.resources.closed) return;
    const generation = this.generation;
    if (!(await this.directoryExists(dir))) {
      logger.debug("SkillWatcherService: skip missing dir", { dir });
      return;
    }
    if (generation !== this.generation) return;
    if (this.watchedDirs.has(dir)) {
      logger.debug("SkillWatcherService: skip already-watched dir", { dir });
      return;
    }
    this.acquireWatcher(dir, true, () => this.onChange(dir));
  }

  private acquireWatcher(dir: string, recursive: boolean, onChange: () => void): void {
    let cancel = () => {};
    cancel = this.resources.hold(this.runner, Effect.acquireRelease(Effect.sync(() => {
      let watcher: NodeFS.FSWatcher;
      try {
        if (recursive) {
          try {
            watcher = NodeFS.watch(dir, { recursive: true }, onChange);
          } catch (err) {
            // Some platforms (BSD, network FS) reject recursive watching.
            logger.debug("SkillWatcherService: recursive watch failed, falling back", { dir, message: String(err) });
            watcher = NodeFS.watch(dir, onChange);
          }
        } else {
          watcher = NodeFS.watch(dir, onChange);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.warn("SkillWatcherService: watch failed", { dir, message });
        return undefined;
      }
      const onError = (err: Error) => {
        logger.debug("SkillWatcherService: watcher error, dropping", { dir, message: err.message });
        cancel();
      };
      watcher.on("error", onError);
      const stop = () => cancel();
      this.watchers.push(stop);
      this.watchedDirs.add(dir);
      return () => {
        watcher.removeListener("error", onError);
        watcher.close();
        const index = this.watchers.indexOf(stop);
        if (index !== -1) this.watchers.splice(index, 1);
        this.watchedDirs.delete(dir);
      };
    }), (release) => Effect.sync(() => release?.())));
  }

  /** Tear down every watcher (called from shutdown / tests). */
  async stopAll(): Promise<void> {
    this.generation += 1;
    for (const cancel of this.watchers.slice()) cancel();
    this.watchers.length = 0;
    this.watchedDirs.clear();
    this.dynamicRoots = [];
    this.skipWarned.clear();
    this.cancelDebounce?.();
    this.cancelDebounce = null;
    this.debouncedListener = undefined;
    this.started = false;
    await this.parentChanges;
  }

  private onChange(dir: string): void {
    if (this.resources.closed) return;
    this.cancelDebounce?.();
    this.cancelDebounce = this.resources.schedule(this.runner, DEBOUNCE_MS, () => {
      this.cancelDebounce = null;
      logger.debug("SkillWatcherService: debounced change", { dir });
      // A SkillService throw must not poison subsequent debounce cycles.
      try {
        this.skills.invalidate();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.debug("SkillWatcherService: invalidate failed", { dir, message });
        return;
      }
      try {
        broadcast("skills.changed", { providerIds: ["claude", "copilot", "cursor"] });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.debug("SkillWatcherService: broadcast failed", { dir, message });
      }
      try {
        this.debouncedListener?.();
      } catch (listenerErr) {
        logger.debug("SkillWatcherService: debounced listener failed", {
          dir,
          message: listenerErr instanceof Error ? listenerErr.message : String(listenerErr),
        });
      }
    });
  }
}
