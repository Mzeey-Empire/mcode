import * as NodeChildProcess from "node:child_process";
import type { ProviderHostPorts, ProviderProcessPort, ProviderSessionKey, ProviderSessionOccupancyPort } from "../host-ports.js";
import { diag } from "@mcode/shared/diagnostics";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Data, Effect, Exit, Fiber, Result, Scope } from "effect";
import { decideOccupancy, NATIVE_TASK_CAP_MS, type NativeTaskAge, type OccupancyPolicy, type OccupancyVerdict } from "./session-occupancy.js";

/** Native background work reported by a provider. */
export interface NativeBackgroundTask extends NativeTaskAge { taskId: string; label: string }

const DEFAULT_IDLE_TTL_MS = 10 * 60 * 1_000;
/** Occupancy epochs start at 1, so closing this one is always a no-op. */
const UNOPENED_EPOCH = 0;
const EVICTION_INTERVAL_MS = 60 * 1_000;
const GRACEFUL_STOP_TIMEOUT_MS = 5_000;

/** Arguments supplied to one private protocol adapter spawn. */
export interface SpawnArgs {
  sessionId: string;
  threadId: string;
  cwd: string;
  permissionMode: string;
  resumeFrom?: string;
  env: Record<string, string>;
}

/** Result of one private protocol adapter spawn. */
export interface SpawnResult<TState> {
  state: TState;
  pids: number[];
}

/** Private protocol operations used by the shared Provider session runtime. */
export interface ProtocolAdapter<TState> {
  spawn(args: SpawnArgs): Promise<SpawnResult<TState>>;
  isBusy(state: TState): boolean;
  backgroundTasks?(state: TState): readonly NativeBackgroundTask[];
  /**
   * Runs first when a session is torn down, before {@link interrupt} and {@link close}, so an
   * adapter can stop holding back output that those waits would otherwise sit behind.
   */
  prepareClose?(state: TState): void;
  interrupt(state: TState): Promise<void> | void;
  close(state: TState): Promise<void> | void;
  isStale(state: TState, args: { cwd: string; permissionMode: string }): boolean;
}

interface SessionRuntimeJobPort {
  readonly isWindowsJob: boolean;
  assign(pid: number): boolean;
  setDescription(pid: number, description: string): void;
}

interface SessionRuntimeEnvironmentPort {
  getEnv(): Record<string, string>;
}

interface SessionRuntimeLoggerPort {
  debug(message: string, context: Record<string, unknown>): void;
  info(message: string, context: Record<string, unknown>): void;
  warn(message: string, context: Record<string, unknown>): void;
}

interface PoolEntry<TState> {
  key: ProviderSessionKey;
  epoch: number;
  state: TState;
  pids: number[];
  lastUsedAt: number;
}

interface ObservedOccupancy {
  verdict: OccupancyVerdict;
  turnBusy: boolean;
  held: boolean;
}

class SpawnRetirementFailure extends Error {
  constructor(cause: unknown) {
    super("Provider session retirement failed during spawn", { cause });
  }
}

class SessionRuntimeClosed extends Data.TaggedError("SessionRuntimeClosed")<{ readonly cause: unknown }> {}
class SessionSpawnFailed extends Data.TaggedError("SessionSpawnFailed")<{ readonly cause: unknown }> {}
class SessionRetirementFailed extends Data.TaggedError("SessionRetirementFailed")<{ readonly cause: unknown }> {}

/** Owns the lifecycle for one Provider's persistent sessions. */
export class SessionRuntime<TState> {
  private readonly sessions = new Map<string, PoolEntry<TState>>();
  private readonly pendingSpawns = new Map<string, Promise<TState>>();
  private readonly stopsDuringSpawn = new Set<string>();
  private readonly teardowns = new Map<string, Promise<void>>();
  private readonly unretired = new Map<string, PoolEntry<TState>>();
  private evictionTimer: ReturnType<typeof setInterval> | null = null;
  private readonly idleTtlMs: number;
  private shuttingDown = false;
  private scope: Scope.Closeable | undefined;
  private scopeClose: Promise<void> | undefined;
  private readonly runner: BoundaryRunner<never>;

  constructor(
    private readonly adapter: ProtocolAdapter<TState>,
    private readonly deps: {
      providerId: string;
      occupancy: ProviderSessionOccupancyPort;
      nativeCapMs?: number;
      jobObject: SessionRuntimeJobPort;
      processes?: ProviderProcessPort;
      envService: SessionRuntimeEnvironmentPort;
      idleTtlMs?: number;
      logger?: SessionRuntimeLoggerPort;
      effect?: ProviderHostPorts["effect"];
    },
  ) {
    this.idleTtlMs = deps.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.runner = deps.effect?.runner ?? { run: runBoundary, start: startBoundary };
  }

  private async runOwned<A, E extends { readonly cause: unknown }>(effect: Effect.Effect<A, E>): Promise<A> {
    const result = await this.runner.run(Effect.withFiber((fiber) => Effect.gen({ self: this }, function* () {
      this.scope ??= yield* Scope.make();
      // Like CodexLifecycle, the pool outlives ManagedRuntime's request fibers.
      // A waiter's cancellation must never interrupt a shared spawn or retirement.
      Fiber.runIn(fiber, this.scope);
      return yield* Effect.result(effect);
    })));
    if (Result.isFailure(result)) throw result.failure.cause;
    return result.success;
  }

  /** Gets a live session and creates it lazily when it is absent or stale. */
  async acquire(args: {
    sessionId: string;
    threadId: string;
    cwd: string;
    permissionMode: string;
    resumeFrom?: string;
    signal?: AbortSignal;
  }): Promise<TState> {
    args.signal?.throwIfAborted();
    if (this.shuttingDown) throw new Error("Provider session runtime is shutting down");
    this.ensureEvictionTimer();
    if (this.teardowns.has(args.sessionId) || this.unretired.has(args.sessionId)) {
      // Providers can hold exclusive resources (state DBs, sockets) that a
      // spawn would race while the previous incarnation is still closing.
      await this.stopBeforeSpawn(args.sessionId, args.signal);
    }
    const existing = this.sessions.get(args.sessionId);
    if (existing) {
      if (this.adapter.isStale(existing.state, args)) {
        await this.stopBeforeSpawn(args.sessionId, args.signal);
      }
      else {
        existing.lastUsedAt = Date.now();
        return existing.state;
      }
    }
    args.signal?.throwIfAborted();
    const pending = this.pendingSpawns.get(args.sessionId);
    if (pending) {
      await waitForAcquisition(pending, args.signal);
      return this.acquire(args);
    }
    const spawn = this.runOwned(this.spawn(args)).finally(() => {
      if (this.pendingSpawns.get(args.sessionId) === spawn) this.pendingSpawns.delete(args.sessionId);
    });
    this.pendingSpawns.set(args.sessionId, spawn);
    return waitForAcquisition(spawn, args.signal);
  }

  private async stopBeforeSpawn(sessionId: string, signal: AbortSignal | undefined): Promise<void> {
    await waitForAcquisition(this.stop(sessionId), signal);
    if (this.shuttingDown) throw new Error("Provider session runtime is shutting down");
  }

  /** Returns the live state for one session. */
  get(sessionId: string): TState | undefined {
    return this.sessions.get(sessionId)?.state;
  }

  /** Records recent use so idle eviction preserves an active session. */
  recordUsage(sessionId: string): void {
    const entry = this.sessions.get(sessionId);
    if (entry) entry.lastUsedAt = Date.now();
  }

  /** Returns the number of live sessions. */
  get size(): number {
    return this.sessions.size;
  }

  /** Returns one bounded snapshot of live session states. */
  states(): TState[] {
    return [...this.sessions.values()].map((entry) => entry.state);
  }

  /** Evicts unprotected non-busy sessions under memory pressure. */
  async evictNonBusy(reason: string, isSessionProtected: (sessionId: string) => boolean = () => false): Promise<{ before: number; after: number; evicted: string[] }> {
    const before = this.sessions.size;
    const evicted: string[] = [];
    const sessions = Array.from(this.sessions);
    for (const [sessionId, entry] of sessions) {
      if (this.sessions.get(sessionId) !== entry || isSessionProtected(sessionId)) continue;
      const verdict = this.decideAndRecordEviction(entry, "memory-pressure");
      if (!verdict.evict) continue;
      evicted.push(sessionId);
      this.deps.logger?.info("SessionRuntime evicting non-busy session", { sessionId, reason });
      await this.stop(sessionId);
    }
    return { before, after: this.sessions.size, evicted };
  }

  /** Stops one session and closes a spawn that completes after the stop request. */
  async stop(sessionId: string): Promise<void> {
    this.closeOccupancy(sessionId);
    const existing = this.teardowns.get(sessionId);
    if (existing) return existing;
    if (this.shuttingDown && !this.pendingSpawns.has(sessionId) && !this.sessions.has(sessionId) && !this.unretired.has(sessionId)) return;
    // Recorded before the work begins so a racing acquire waits instead of
    // spawning alongside teardown or joining a spawn that is being stopped.
    const work = Promise.resolve().then(() => this.runOwned(this.performStop(sessionId)));
    this.teardowns.set(sessionId, work);
    try {
      await work;
    } finally {
      if (this.teardowns.get(sessionId) === work) this.teardowns.delete(sessionId);
    }
  }

  private closeOccupancy(sessionId: string): void {
    const entry = this.sessions.get(sessionId) ?? this.unretired.get(sessionId);
    if (entry) this.deps.occupancy.closeSession(entry.key, entry.epoch);
  }

  private performStop(sessionId: string): Effect.Effect<void, SessionRetirementFailed> {
    return Effect.gen({ self: this }, function* () {
      const pending = this.pendingSpawns.get(sessionId);
      if (pending) {
        this.stopsDuringSpawn.add(sessionId);
        yield* Effect.tryPromise({
          try: async () => {
            try { await pending; }
            catch (error) { if (error instanceof SpawnRetirementFailure) throw error.cause; }
          },
          catch: (cause) => new SessionRetirementFailed({ cause }),
        }).pipe(Effect.ensuring(Effect.sync(() => { this.stopsDuringSpawn.delete(sessionId); })));
      }
      const entry = this.sessions.get(sessionId) ?? this.unretired.get(sessionId);
      if (!entry) return;
      this.sessions.delete(sessionId);
      yield* this.retire(sessionId, entry);
    });
  }

  /** Stops all sessions and rejects later acquisitions. */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const entry of this.sessions.values()) this.reportProtectedShutdown(entry);
    if (this.evictionTimer) {
      clearInterval(this.evictionTimer);
      this.evictionTimer = null;
    }
    // A session leaves the pool before native close finishes, so pool entries alone miss active teardowns.
    const teardowns = [...this.teardowns.values()];
    const sessionIds = new Set([...this.pendingSpawns.keys(), ...this.sessions.keys(), ...this.unretired.keys()]);
    const results = await Promise.allSettled([...teardowns, ...[...sessionIds].map((sessionId) => this.stop(sessionId))]);
    const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (failures.length > 0) throw new AggregateError(failures, "Provider session shutdown failed");
    // Failed retirements retain their scope so a later shutdown can retry them.
    // Repeated provider shutdown can arrive after the owning Codex lifecycle has closed.
    if (this.scope) await (this.scopeClose ??= this.runner.run(Scope.close(this.scope, Exit.void)));
  }

  private spawn(args: {
    sessionId: string;
    threadId: string;
    cwd: string;
    permissionMode: string;
    resumeFrom?: string;
  }): Effect.Effect<TState, SessionSpawnFailed | SessionRetirementFailed | SessionRuntimeClosed> {
    return Effect.gen({ self: this }, function* () {
      const result = yield* Effect.tryPromise({
        try: () => this.adapter.spawn({ ...args, env: this.deps.envService.getEnv() }),
        catch: (cause) => new SessionSpawnFailed({ cause }),
      });
      if (this.shuttingDown || this.stopsDuringSpawn.has(args.sessionId)) {
        yield* this.retire(args.sessionId, { ...result, lastUsedAt: Date.now(), key: { providerId: this.deps.providerId, threadId: args.threadId }, epoch: UNOPENED_EPOCH }).pipe(
          Effect.mapError((failure) => new SessionRetirementFailed({ cause: new SpawnRetirementFailure(failure.cause) })),
        );
        return yield* Effect.fail(new SessionRuntimeClosed({ cause: new Error(`Provider session stopped during spawn: ${args.sessionId}`) }));
      }
      return yield* Effect.try({
        try: () => {
          if (this.deps.processes) {
            for (const pid of result.pids) this.deps.processes.attach(pid, `mcode session ${args.sessionId}`);
          } else if (this.deps.jobObject.isWindowsJob) {
            for (const pid of result.pids) {
              this.deps.jobObject.assign(pid);
              this.deps.jobObject.setDescription(pid, `mcode session ${args.sessionId}`);
            }
          }
          const key = { providerId: this.deps.providerId, threadId: args.threadId };
          const epoch = this.deps.occupancy.openSession(key);
          this.sessions.set(args.sessionId, { ...result, lastUsedAt: Date.now(), key, epoch });
          return result.state;
        },
        catch: (cause) => new SessionSpawnFailed({ cause }),
      });
    });
  }

  private ensureEvictionTimer(): void {
    if (this.evictionTimer) return;
    this.evictionTimer = setInterval(() => {
      void this.evictIdle().catch((error: unknown) => {
        this.deps.logger?.warn("SessionRuntime idle eviction failed", { error: errorMessage(error) });
      });
    }, EVICTION_INTERVAL_MS);
    this.evictionTimer.unref?.();
  }

  private async evictIdle(): Promise<void> {
    const sessions = Array.from(this.sessions);
    for (const [sessionId, entry] of sessions) {
      if (this.sessions.get(sessionId) !== entry) continue;
      const verdict = this.decideAndRecordEviction(entry, "idle");
      if (verdict.evict) {
        this.deps.logger?.info("SessionRuntime evicting idle session", { sessionId, reason: verdict.reason });
        await this.stop(sessionId);
      }
    }
  }

  private observeOccupancy(entry: PoolEntry<TState>, mode: OccupancyPolicy["mode"]): ObservedOccupancy {
    const now = Date.now();
    const occupancy = this.deps.occupancy.read(entry.key, now);
    const turnBusy = this.adapter.isBusy(entry.state);
    const verdict = decideOccupancy({
      now,
      clock: entry.lastUsedAt,
      turnBusy,
      nativeTasks: this.adapter.backgroundTasks?.(entry.state) ?? [],
      occupancy,
      policy: { mode, idleTtlMs: this.idleTtlMs, nativeCapMs: this.deps.nativeCapMs ?? NATIVE_TASK_CAP_MS },
    });
    return { verdict, turnBusy, held: occupancy.held };
  }

  private decideAndRecordEviction(entry: PoolEntry<TState>, mode: OccupancyPolicy["mode"]): OccupancyVerdict {
    const { verdict, turnBusy, held } = this.observeOccupancy(entry, mode);
    if (verdict.evict) {
      const { reason, idleMs, nativeTasks, nativeProtecting } = verdict;
      diag.emit("session.evict", { th: entry.key.threadId }, () => ({ reason, idleMs, turnBusy, nativeTasks, nativeProtecting, held }));
    }
    return verdict;
  }

  private reportProtectedShutdown(entry: PoolEntry<TState>): void {
    const { verdict, held } = this.observeOccupancy(entry, "idle");
    if (!held && verdict.nativeProtecting === 0) return;
    const counts = { held, nativeTasks: verdict.nativeTasks, nativeProtecting: verdict.nativeProtecting };
    diag.emit("session.shutdown-held", { th: entry.key.threadId }, () => counts);
    this.deps.logger?.warn("SessionRuntime shutting down protected session", { threadId: entry.key.threadId, ...counts });
  }

  private retire(sessionId: string, entry: PoolEntry<TState>): Effect.Effect<void, SessionRetirementFailed> {
    return Effect.gen({ self: this }, function* () {
      this.deps.occupancy.closeSession(entry.key, entry.epoch);
      this.unretired.set(sessionId, entry);
      yield* Effect.tryPromise({
        try: () => this.closeEntry(sessionId, entry),
        catch: (cause) => new SessionRetirementFailed({ cause }),
      });
      this.unretired.delete(sessionId);
    });
  }

  private async closeEntry(sessionId: string, entry: PoolEntry<TState>): Promise<void> {
    try {
      this.adapter.prepareClose?.(entry.state);
    } catch (error) {
      this.deps.logger?.warn("SessionRuntime close preparation failed", { sessionId, error: errorMessage(error) });
    }
    const interrupt = Promise.resolve().then(() => this.adapter.interrupt(entry.state)).catch((error: unknown) => {
      this.deps.logger?.warn("SessionRuntime interrupt failed", { sessionId, error: errorMessage(error) });
    });
    if (!await settlesWithin(interrupt, GRACEFUL_STOP_TIMEOUT_MS)) {
      this.deps.logger?.info("SessionRuntime interrupt grace expired; closing session", { sessionId });
    }
    const close = Promise.resolve().then(() => this.adapter.close(entry.state)).catch((error: unknown) => {
      this.deps.logger?.warn("SessionRuntime close failed", { sessionId, error: errorMessage(error) });
      throw error;
    });
    if (!await settlesWithin(close.then(() => undefined, () => undefined), GRACEFUL_STOP_TIMEOUT_MS)) {
      this.deps.logger?.info("SessionRuntime close grace expired; terminating owned processes", { sessionId });
    }
    const results = await Promise.allSettled([close, this.hardKill(entry.pids)]);
    const failure = results.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  }

  private async hardKill(pids: number[]): Promise<void> {
    if (this.deps.processes) {
      const results = await Promise.allSettled(pids.map((pid) => this.deps.processes!.terminateTree(pid)));
      const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
      if (failures.length > 0) throw new AggregateError(failures, "Provider process retirement failed");
      return;
    }
    await Promise.all(pids.map((pid) => new Promise<void>((resolve) => {
      if (this.deps.jobObject.isWindowsJob) {
        NodeChildProcess.execFile("taskkill", ["/T", "/F", "/PID", String(pid)], { windowsHide: true }, (error) => {
          if (error) this.deps.logger?.debug("taskkill failed (process may have exited)", { pid, error: errorMessage(error) });
          resolve();
        });
        return;
      }
      try {
        process.kill(pid);
      } catch (error) {
        this.deps.logger?.debug("process.kill failed (process may have exited)", { pid, error: errorMessage(error) });
      }
      resolve();
    })));
  }
}

async function settlesWithin(operation: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
    timer.unref?.();
  });
  try { return await Promise.race([operation.then(() => true), deadline]); }
  finally { clearTimeout(timer); }
}

async function waitForAcquisition<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation;
  let abort!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
  try {
    const result = await Promise.race([operation, cancelled]);
    signal.throwIfAborted();
    return result;
  } finally { signal.removeEventListener("abort", abort); }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
