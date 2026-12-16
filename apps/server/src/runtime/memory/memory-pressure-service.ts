/**
 * Lifecycle-aware memory pressure management.
 * Tracks idle state and active-turn memory pressure, then asks callers to shed
 * memory at warning and critical levels. Under Bun the measurement is
 * process RSS against the configured soft budget; there is no fatal heap
 * ceiling, so pressure never blocks new turns.
 */

import { gc } from "bun";
import type { Database } from "bun:sqlite";
import { logger } from "@mcode/shared";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import type { SettingsService } from "../../features/settings/settings-service.js";
import type { ApplicationDatabaseWriter } from "../persistence/sqlite/application-database-writer.js";
import { sqliteOptimizeWriteOperation } from "../persistence/sqlite/sqlite-maintenance-write-operation.js";
import {
  applySQLiteCacheBudget,
} from "../persistence/sqlite/sqlite-connection-policy.js";
import {
  sampleRuntimeMemory,
  type RuntimeMemoryMeasurement,
} from "./runtime-memory-sampler.js";

/**
 * Idle state levels, from most active to most aggressive reclamation.
 * - `active`: at least one agent session is running or the user just interacted.
 * - `warm-idle`: no active sessions for 30s; SQLite shrunk, minor GC fired.
 * - `background-idle`: window is backgrounded and idle for 60s; full GC + reduced cache.
 */
type IdleState = "active" | "warm-idle" | "background-idle";

/** Active server-memory pressure level derived from measured use and its budget. */
export type MemoryPressureLevel = "normal" | "warning" | "critical";

/** Server-memory pressure snapshot broadcast to provider and pool shedding hooks. */
export interface MemoryPressureSnapshot {
  /** Current server-memory pressure level. */
  level: MemoryPressureLevel;
  /** Whether the sample is V8 heap use or Bun process RSS. */
  source: RuntimeMemoryMeasurement["source"];
  /** Measured memory bytes at the sample. */
  usedBytes: number;
  /** V8 heap limit or Bun's configured soft process budget in bytes. */
  budgetBytes: number;
  /** Measured bytes divided by the pressure budget. */
  ratio: number;
}

/** Warm idle delay: 30 seconds after last agent finishes. */
const WARM_IDLE_DELAY_MS = 30_000;

/** Background idle delay: 60 seconds after window loses focus. */
const BACKGROUND_IDLE_DELAY_MS = 60_000;

/** Poll interval while at least one turn is active. */
const ACTIVE_MEMORY_POLL_MS = 1_000;

/** Warning threshold: output buffering sheds memory and idle pools are evicted. */
const WARNING_HEAP_RATIO = 0.8;

/** Critical threshold: a second shedding pass fires at this level. */
const CRITICAL_HEAP_RATIO = 0.9;

/** Minimum time between full GC invocations (5 minutes). */
const MIN_FULL_GC_INTERVAL_MS = 5 * 60_000;

/** Manages memory pressure based on application idle state and runtime memory use. */
export class MemoryPressureService {
  private state: IdleState = "active";
  private warmIdleTimer: (() => void) | null = null;
  private backgroundIdleTimer: (() => void) | null = null;
  private activeMemoryTimer: (() => void) | null = null;
  private idleCollectionTimer: (() => void) | null = null;
  private isWindowBackground = false;
  private lastFullGcAt = 0;
  private readonly activeTurns = new Set<string>();
  private readonly turnHighWater = new Map<string, MemoryPressureSnapshot>();
  private readonly pressureListeners = new Set<(snapshot: MemoryPressureSnapshot) => void>();
  private pendingOptimization: Promise<void> | undefined;
  private disposed = false;
  private pressure: MemoryPressureSnapshot = {
    level: "normal",
    source: "v8-heap",
    usedBytes: 0,
    budgetBytes: 0,
    ratio: 0,
  };

  /** Creates the service with a reference to the SQLite database. */
  constructor(
    private readonly db: Database,
    private readonly settings: Pick<SettingsService, "get">,
    private readonly writer: ApplicationDatabaseWriter,
    private readonly effects?: { context: Context.Context<never>; scope: Scope.Closeable },
  ) {}

  /** Owns memory timers and admitted maintenance in a separately closable runtime scope. */
  static layer(db: Database, settings: Pick<SettingsService, "get">, writer: ApplicationDatabaseWriter) {
    return Layer.effect(MemoryPressureEffects)(Effect.gen(function* () {
      const scope = yield* Scope.fork(yield* Effect.scope);
      const context = yield* Effect.context();
      return yield* Effect.acquireRelease(
        Effect.sync(() => new MemoryPressureService(db, settings, writer, { context, scope })),
        (service) => Effect.promise(() => service.stop()),
      ).pipe(Effect.provideService(Scope.Scope, scope));
    }));
  }

  /** Current idle state. Exposed for diagnostics. */
  get currentState(): IdleState {
    return this.state;
  }

  /** Current active-turn memory pressure. Exposed for diagnostics. */
  get currentPressure(): MemoryPressureSnapshot {
    return this.pressure;
  }

  /** Register a listener invoked when active-turn memory pressure changes level. */
  onPressureChange(listener: (snapshot: MemoryPressureSnapshot) => void): () => void {
    this.pressureListeners.add(listener);
    return () => {
      this.pressureListeners.delete(listener);
    };
  }

  /**
   * Signal that an agent has started or the user is interacting.
   * Cancels all idle timers and restores normal cache levels if coming
   * from background-idle. Warm-idle does not change cache_size, so no
   * restore is needed when transitioning from warm-idle to active.
   */
  markActive(threadId?: string): void {
    if (this.disposed) return;
    this.clearIdleTimers();
    if (this.state === "background-idle") {
      this.restoreFromBackground();
    }
    this.state = "active";
    if (threadId) {
      this.activeTurns.add(threadId);
      this.startActiveMemoryPolling();
      this.sampleActiveMemory();
    }
  }

  /**
   * Signal that a thread or all agents are idle.
   * Starts the appropriate idle timer only when no active turns remain.
   */
  markIdle(threadId?: string): void {
    if (this.disposed) return;
    if (threadId) {
      this.finishActiveTurn(threadId);
      if (this.activeTurns.size > 0) {
        if (this.pressure.level !== "normal") {
          this.notifyPressureListeners(this.pressure);
        }
        return;
      }
    }
    if (!threadId && this.activeTurns.size > 0) return;
    this.stopActiveMemoryPolling();
    if (this.pressure.level !== "normal") {
      // Completion callbacks still hold turn data until their stack unwinds.
      this.idleCollectionTimer?.();
      this.idleCollectionTimer = startBoundary(Effect.callback<void>((resume) => {
        const timer = setImmediate(() => resume(Effect.sync(() => {
          if (!this.disposed && this.activeTurns.size === 0) gc(true);
        })));
        return Effect.sync(() => clearImmediate(timer));
      }));
    }
    this.setPressure({ level: "normal", source: this.pressure.source, usedBytes: 0, budgetBytes: 0, ratio: 0 });
    this.clearIdleTimers();
    if (this.isWindowBackground) {
      this.backgroundIdleTimer = this.startTimer(BACKGROUND_IDLE_DELAY_MS, () => this.enterBackgroundIdle());
    } else {
      this.warmIdleTimer = this.startTimer(WARM_IDLE_DELAY_MS, () => this.enterWarmIdle());
    }
  }

  /**
   * Signal that the application window has lost focus.
   * If no agents are running, starts the background idle timer.
   */
  markBackground(): void {
    if (this.disposed) return;
    this.isWindowBackground = true;
    if (this.activeTurns.size > 0 || this.state === "active") return;
    this.clearIdleTimers();
    this.backgroundIdleTimer = this.startTimer(BACKGROUND_IDLE_DELAY_MS, () => this.enterBackgroundIdle());
  }

  /**
   * Signal that the application window has regained focus.
   * Restores cache levels if in background idle.
   */
  markForeground(): void {
    if (this.disposed) return;
    this.isWindowBackground = false;
    if (this.state === "background-idle") {
      this.restoreFromBackground();
      this.state = "warm-idle";
    }
    if (this.backgroundIdleTimer) {
      this.backgroundIdleTimer();
      this.backgroundIdleTimer = null;
    }
  }

  /** Stop timers and await admitted statistics maintenance before the writer closes. */
  dispose(): Promise<void> {
    if (this.effects) return runBoundary(Scope.close(this.effects.scope, Exit.void));
    return this.stop();
  }

  private stop(): Promise<void> {
    this.disposed = true;
    this.clearIdleTimers();
    this.stopActiveMemoryPolling();
    this.idleCollectionTimer?.();
    return this.pendingOptimization ?? Promise.resolve();
  }

  /** Test hook for deterministic runtime-memory sampling. */
  sampleActiveMemoryForTest(measurement: RuntimeMemoryMeasurement): void {
    this.sampleActiveMemory(measurement);
  }

  private startActiveMemoryPolling(): void {
    if (this.activeMemoryTimer) return;
    this.activeMemoryTimer = this.startTimer(ACTIVE_MEMORY_POLL_MS, () => this.sampleActiveMemory(), true);
  }

  private startTimer(delayMs: number, callback: () => void, repeat = false): () => void {
    if (!this.effects) {
      // Direct callers retain their host clock; the fiber owns its cancellation.
      return startBoundary(Effect.callback<void>((resume) => {
        const fire = repeat ? callback : () => resume(Effect.sync(callback));
        const timer = repeat ? setInterval(fire, delayMs) : setTimeout(fire, delayMs);
        if (repeat) timer.unref?.();
        return Effect.sync(() => { if (repeat) clearInterval(timer); else clearTimeout(timer); });
      }));
    }
    const tick = Effect.sleep(delayMs).pipe(Effect.andThen(Effect.sync(callback)));
    const timer = repeat ? Effect.forever(tick) : tick;
    return startBoundary(Effect.provideContext(timer, this.effects.context));
  }

  private stopActiveMemoryPolling(): void {
    if (!this.activeMemoryTimer) return;
    this.activeMemoryTimer();
    this.activeMemoryTimer = null;
  }

  private sampleActiveMemory(measurement = this.measureRuntimeMemory()): void {
    if (this.activeTurns.size === 0) return;
    const snapshot = this.snapshot(measurement);

    for (const threadId of this.activeTurns) {
      const prev = this.turnHighWater.get(threadId);
      if (!prev || snapshot.usedBytes > prev.usedBytes) {
        this.turnHighWater.set(threadId, snapshot);
      }
    }
    this.setPressure(snapshot);
  }

  private measureRuntimeMemory(): RuntimeMemoryMeasurement {
    return sampleRuntimeMemory(this.settings.get().server.memory.heapMb);
  }

  private snapshot(measurement: RuntimeMemoryMeasurement): MemoryPressureSnapshot {
    const ratio = measurement.usedBytes / measurement.budgetBytes;
    const level: MemoryPressureLevel =
      ratio >= CRITICAL_HEAP_RATIO
        ? "critical"
        : ratio >= WARNING_HEAP_RATIO
          ? "warning"
          : "normal";
    return { level, ...measurement, ratio };
  }

  private setPressure(snapshot: MemoryPressureSnapshot): void {
    const previousLevel = this.pressure.level;
    this.pressure = snapshot;
    if (previousLevel === snapshot.level) return;
    logger.info("Memory pressure level changed", {
      level: snapshot.level,
      ratio: snapshot.ratio,
      source: snapshot.source,
      usedBytes: snapshot.usedBytes,
      budgetBytes: snapshot.budgetBytes,
    });
    this.notifyPressureListeners(snapshot);
    if (snapshot.level !== "normal") gc(false);
  }

  private notifyPressureListeners(snapshot: MemoryPressureSnapshot): void {
    for (const listener of this.pressureListeners) {
      try {
        listener(snapshot);
      } catch (err) {
        logger.warn("Memory pressure listener failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private finishActiveTurn(threadId: string): void {
    this.activeTurns.delete(threadId);
    const highWater = this.turnHighWater.get(threadId);
    if (highWater) {
      logger.info("Agent turn memory high-watermark", {
        threadId,
        source: highWater.source,
        usedBytes: highWater.usedBytes,
        budgetBytes: highWater.budgetBytes,
        ratio: highWater.ratio,
      });
      this.turnHighWater.delete(threadId);
    }
  }

  /**
   * Transition to warm-idle: fires SQLite shrink_memory pragma and a minor
   * GC pass. Cache size is left unchanged; only background-idle reduces it.
   */
  private enterWarmIdle(): void {
    this.state = "warm-idle";
    logger.info("Entering warm idle: shrinking SQLite + minor GC");
    const startedAt = performance.now();
    this.pendingOptimization ??= this.optimizeDatabase();
    try {
      this.db.run("PRAGMA shrink_memory");
    } catch (err) {
      logger.warn("shrink_memory failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    gc(false);
    // These synchronous ops block the event loop; the duration ties stalls to
    // the health-probe failures they can cause.
    logger.info("Warm idle cache reclamation completed", {
      durationMs: Math.round(performance.now() - startedAt),
    });
  }

  private async optimizeDatabase(): Promise<void> {
    try {
      await this.writer.execute(sqliteOptimizeWriteOperation, undefined);
    } catch (err) {
      logger.warn("SQLite optimization failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.pendingOptimization = undefined;
    }
  }

  /**
   * Transition to background-idle: reduces SQLite cache_size to 500KB then
   * fires a full mark-sweep-compact GC, subject to a 5-minute cooldown.
   * State is set last so it always reflects the actual DB state.
   */
  private enterBackgroundIdle(): void {
    logger.info("Entering background idle: full GC + cache reduction");
    const startedAt = performance.now();
    try {
      applySQLiteCacheBudget(this.db, "background");
    } catch (err) {
      logger.warn("cache_size reduction failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    const now = Date.now();
    if (now - this.lastFullGcAt > MIN_FULL_GC_INTERVAL_MS) {
      this.lastFullGcAt = now;
      gc(true);
    }
    this.state = "background-idle";
    logger.info("Background idle maintenance completed", {
      durationMs: Math.round(performance.now() - startedAt),
    });
  }

  /**
   * Restore SQLite cache_size to the normal 2MB level after leaving
   * background-idle. Called by both markActive() and markForeground().
   */
  private restoreFromBackground(): void {
    logger.info("Restoring from background idle: normal cache size");
    try {
      applySQLiteCacheBudget(this.db, "active");
    } catch (err) {
      logger.warn("cache_size restore failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Cancel any pending warm-idle and background-idle timers. */
  private clearIdleTimers(): void {
    if (this.warmIdleTimer) {
      this.warmIdleTimer();
      this.warmIdleTimer = null;
    }
    if (this.backgroundIdleTimer) {
      this.backgroundIdleTimer();
      this.backgroundIdleTimer = null;
    }
  }
}

/** The memory facade shared by Effect and synchronous container consumers. */
export class MemoryPressureEffects extends Context.Service<MemoryPressureEffects, MemoryPressureService>()("@mcode/server/MemoryPressure") {}
