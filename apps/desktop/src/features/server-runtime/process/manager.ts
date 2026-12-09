/**
 * Child process lifecycle manager for the Mcode server.
 * Spawns the server as a detached child process, polls for readiness,
 * and provides restart/shutdown capabilities.
 */

import { app } from "electron";
import { Cause, Effect, Exit, Scope } from "effect";
import type { BoundaryRunner } from "@mcode/shared/effect";
import type { LaunchEvent } from "../../launch-window/launch-state.js";
import { readStartupWork } from "../../launch-window/progress-reader.js";
import { SERVER_STARTUP_TIMEOUT_MS, type LaunchRecord, type MainLaunchMark } from "@mcode/contracts/launch-telemetry";
import type * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { getMcodeDir } from "@mcode/shared";
import { STARTUP_DISK_FULL_EXIT_CODE } from "@mcode/contracts/startup-failure";
import {
  getServerPortBand,
  resolveServerPathsEffect,
  SERVER_LOG_PATH,
  spawnServerProcess,
} from "./child.js";
import {
  attachServerExitHandler,
  PlannedRestartCoordinator,
} from "./exit-tracking.js";
import {
  isPortInRange,
  lockFilePath,
  readPreferredPort,
  readServerLockWithRetryEffect,
  sameOwnedServerIdentity,
  tryExistingServer,
  type OwnedServerIdentity,
  type ServerLock,
} from "./lock.js";
import {
  acquireStartupLockScoped,
  createStartupLockDependencies,
  findAvailablePort,
} from "./startup.js";
import { runServerOperation, ServerLockInvalid, ServerProcessStartFailed, ServerReadinessFailed, ServerShutdownFailed, type ServerSupervisionError } from "./supervision-errors.js";
import { forceKillServerProcessTree, stopServerHeldByLockEffect } from "./shutdown.js";
import { serverLogTail } from "./server-log-tail.js";
import { diskFullRefusalError, isDiskFullError, readStartupRefusal, ServerStartupRefusedError } from "./startup-failure.js";

/** Interval between server readiness probes. */
const HEALTH_POLL_INTERVAL = 25;

/** Number of lock-file reads after readiness passes. */
const LOCK_READ_ATTEMPTS = 10;

/** Interval between lock-file reads after readiness passes. */
const LOCK_READ_INTERVAL_MS = 200;

/**
 * Bounds a hung lock read. Health starts the launch record's 120 s usable-frame wait, whose telemetry read needs this
 * lock's token, so startup must fail well before that wait ends.
 */
const LOCK_READ_TIMEOUT_MS = 10_000;

/** Port band for the desktop mode active when Electron loads this module. */
const { min: PORT_MIN, max: PORT_MAX } = getServerPortBand();

/** The app launch a spawned server records, and where server start milestones go. */
export type ServerLaunchHooks = {
  launchId: string;
  mark(name: MainLaunchMark): void;
  /** Reports health before the window connects. */
  healthy(serverMode: LaunchRecord["serverMode"]): void;
};

/** Manages the lifecycle of the detached Mcode server process. */
export class ServerManager {
  /** Reports only this manager's spawned process, never a reused server. */
  onStartupEvent: ((event: LaunchEvent) => void) | null = null;

  private reportSpawned(): void {
    this.onStartupEvent?.({ type: "spawned", startupId: this.startupId });
  }
  private serverProcess: NodeChildProcess.ChildProcess | null = null;
  private serverProcessGeneration = 0;
  private supervisionScope: Scope.Closeable | null = null;
  private ownedServerIdentity: OwnedServerIdentity | null = null;
  private ownedServerProcess: NodeChildProcess.ChildProcess | null = null;
  private _port = 0;
  private startupId = "";
  private serverExitCode: number | null = null;
  private _authToken = "";
  private _ipcPath = "";
  private _reusedExisting = false;
  private readonly plannedExitProcesses = new Set<NodeChildProcess.ChildProcess>();
  private readonly plannedRestartCoordinator = new PlannedRestartCoordinator();
  private inFlightStart: Effect.Effect<{ port: number; authToken: string }, ServerSupervisionError> | null = null;
  // Quit during startup is permanent because this manager is not used after quit.
  private startCancelled = false;
  /** Only the first spawn gets the launch ID, so a server respawned after a crash cannot report as the launch's. */
  private launchServerSpawned = false;

  /** Callback invoked when the current server exits without a planned shutdown. */
  onUnexpectedExit: ((code: number | null) => void) | null = null;

  constructor(
    private readonly platform: NodeJS.Platform,
    private readonly launch?: ServerLaunchHooks,
    private readonly runner?: BoundaryRunner<never>,
  ) {}

  /** The port the server is listening on. */
  get port(): number {
    return this._port;
  }

  /** The auth token required to connect to the server. */
  get authToken(): string {
    return this._authToken;
  }

  /** Whether this instance reused a server started by another Electron process. */
  get reusedExisting(): boolean {
    return this._reusedExisting;
  }

  /** IPC path for the server's fast-path push transport. */
  get ipcPath(): string {
    return this._ipcPath;
  }

  /** Start a server or reuse a healthy lock-owned server in this mode's port band. */
  async start(): Promise<{ port: number; authToken: string }> {
    return runServerOperation(this.coalesceStartOperation(() => this.startServerEffect()), this.runner);
  }

  /** Clean up a failed launch before allowing another startup cycle. */
  retryFailedStart(): Promise<{ port: number; authToken: string }> {
    this.stopStartingServer();
    this.startCancelled = false;
    return this.start();
  }

  /**
   * Share one in-flight lifecycle operation across concurrent callers. Crash and
   * health recovery can request a start or restart at the same time; joining the
   * running operation keeps them from racing the startup lock or replacing a
   * server that another path is already bringing up. Effect's cache interrupts
   * the shared operation only after its last waiter leaves.
   */
  private coalesceStartOperation(
    operation: () => Effect.Effect<{ port: number; authToken: string }, ServerSupervisionError>,
  ) {
    return Effect.gen({ self: this }, function* () {
      if (!this.inFlightStart) {
        this.inFlightStart = yield* Effect.cached(Effect.suspend(operation).pipe(
          Effect.ensuring(Effect.sync(() => { this.inFlightStart = null; })),
        ));
      }
      return yield* this.inFlightStart;
    });
  }

  /** Run one startup cycle under the shared lifecycle operation. */
  private startServer(): Effect.Effect<{ port: number; authToken: string }, ServerSupervisionError> | Promise<{ port: number; authToken: string }> {
    const replacedProcesses = new Set<NodeChildProcess.ChildProcess>();
    return Effect.gen({ self: this }, function* () {
      for (;;) {
        const reusableServer =
          yield* this.tryReuseExistingServer(replacedProcesses);
        if (reusableServer) return reusableServer;
        const sentinelPath = NodePath.join(getMcodeDir(), "server.starting");
        const startup = Effect.gen({ self: this }, function* () {
          const startupLock = yield* acquireStartupLockScoped(
            createStartupLockDependencies(sentinelPath, () =>
              tryExistingServer(lockFilePath(getMcodeDir()), PORT_MIN, PORT_MAX),
            ),
          );
          if (startupLock.kind === "existing") return startupLock;
          const server = yield* this.startNewServer();
          return { kind: "started" as const, server };
        });
        const startupLock = yield* Effect.scoped(startup);
        if (startupLock.kind === "existing") {
          const existingServer = yield* this.useExistingServer(
            startupLock.lock,
            replacedProcesses,
          );
          if (existingServer) return existingServer;
          continue;
        }
        return startupLock.server;
      }
    }).pipe(
      Effect.onExit((exit) => Effect.sync(() => {
        if (Exit.isFailure(exit)) this.clearPlannedExits(replacedProcesses);
      })),
      // The startup lock and server log can fill the disk before the server runs.
      Effect.mapError((error) => isDiskFullError(error.cause)
        ? new ServerProcessStartFailed({ cause: diskFullRefusalError(error.cause.message) })
        : error),
    );
  }

  /** Probe the current server health endpoint with a short cancellation timeout. */
  async isHealthy(): Promise<boolean> {
    if (!this._port) return false;
    try {
      const response = await fetch(`http://127.0.0.1:${this._port}/health`, {
        signal: AbortSignal.timeout(3_000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  /** Replace an owned server, wait briefly, and start a fresh server. */
  async restart(): Promise<void> {
    const replacedProcess = this.serverProcess;
    await runServerOperation(this.coalesceStartOperation(() => Effect.gen({ self: this }, function* () {
      if (!this._reusedExisting) yield* this.forceReplaceEffect();
      yield* Effect.sleep(500);
      return yield* this.startServerEffect();
    })).pipe(Effect.onExit((exit) => Effect.sync(() => {
      // A joined start may never replace the child; its next real crash must report.
      if (Exit.isFailure(exit) || this.serverProcess === replacedProcess) this.clearPlannedExit(replacedProcess);
    }))), this.runner);
  }

  /** Restart an owned server without reporting its replaced child as a crash. */
  restartPlanned(): Promise<void> {
    return this.plannedRestartCoordinator.restart(
      this._reusedExisting,
      this.serverProcess,
      this.plannedExitProcesses,
      () => this.restart(),
    );
  }

  /** Detach from an owned child without killing its process or process group. */
  shutdown(): void {
    if (this._reusedExisting || !this.serverProcess) return;
    this.detachServerProcess();
  }

  /** Stop a spawned server whose start has not finished and prevent any later spawn during quit. */
  stopStartingServer(): void {
    this.startCancelled = true;
    const child = this.serverProcess;
    if (!child || child === this.ownedServerProcess) return;

    this.killAsPlannedExit(child);
  }

  /** Kill a live child's process tree without triggering crash recovery. */
  private killAsPlannedExit(child: NodeChildProcess.ChildProcess): void {
    if (
      !child.pid ||
      child.exitCode !== null ||
      child.signalCode !== null
    ) return;

    this.plannedExitProcesses.add(child);
    try {
      forceKillServerProcessTree(child.pid, this.platform);
    } catch (error) {
      this.plannedExitProcesses.delete(child);
      throw error;
    }
  }

  /** Gracefully stop the in-band lock holder before an application update. */
  stopServerHeldByLock(): Promise<void>;
  /** Compose shutdown inside an existing lifecycle fiber without a nested boundary. */
  stopServerHeldByLock(asEffect: true): Effect.Effect<void, ServerShutdownFailed>;
  stopServerHeldByLock(asEffect = false): Promise<void> | Effect.Effect<void, ServerShutdownFailed> {
    const stop = this.stopServerHeldByLockEffect();
    return asEffect ? stop : runServerOperation(stop, this.runner);
  }

  private stopServerHeldByLockEffect() {
    return Effect.gen({ self: this }, function* () {
      const identity = this.ownedServerIdentity;
      const child = this.ownedServerProcess;
      const generation = this.serverProcessGeneration;
      const result = yield* stopServerHeldByLockEffect({
        lockPath: lockFilePath(getMcodeDir()),
        portMin: PORT_MIN,
        portMax: PORT_MAX,
        ownedIdentity: identity,
        ownedProcess: this.currentOwnedProcess(),
        platform: this.platform,
        isCurrentOwner: () => this.ownedServerIdentity === identity &&
          this.ownedServerProcess === child && this.serverProcessGeneration === generation,
      });
      if (result.clearOwnedIdentity && this.ownedServerIdentity === identity &&
        this.ownedServerProcess === child && this.serverProcessGeneration === generation) {
        this.clearOwnedServer();
      }
    });
  }

  /** Stop the lock holder so a different server version can replace it. */
  async forceReplace(): Promise<void> {
    await runServerOperation(this.forceReplaceEffect(), this.runner);
  }

  private forceReplaceEffect() {
    return Effect.gen({ self: this }, function* () {
      const plannedProcess = this.markCurrentExitAsPlanned();
      const stop: Effect.Effect<void, ServerShutdownFailed> | Promise<void> = this.stopServerHeldByLock(true);
      const operation = Effect.isEffect(stop) ? stop : Effect.tryPromise({
        try: () => stop,
        catch: (cause) => new ServerShutdownFailed({ cause }),
      });
      yield* operation.pipe(Effect.onExit((exit) => Effect.sync(() => {
        if (Exit.isFailure(exit)) this.clearPlannedExit(plannedProcess);
      })));
    });
  }

  private startServerEffect() {
    return Effect.suspend(() => {
      const start = this.startServer();
      // Existing lifecycle tests substitute the Promise startup facade.
      return Effect.isEffect(start) ? start : Effect.tryPromise({
        try: () => start,
        catch: (cause) => new ServerProcessStartFailed({ cause }),
      });
    });
  }

  /** Reuse a valid in-band server unless its version differs from this app. */
  private tryReuseExistingServer(
    replacedProcesses: Set<NodeChildProcess.ChildProcess>,
  ) {
    return Effect.gen({ self: this }, function* () {
      const existing = yield* Effect.tryPromise({
        try: () => tryExistingServer(lockFilePath(getMcodeDir()), PORT_MIN, PORT_MAX),
        catch: (cause) => new ServerLockInvalid({ cause }),
      });
      if (!existing) return null;
      return yield* this.useExistingServer(existing, replacedProcesses);
    });
  }

  /** Apply a lock-owned server to this manager or replace a version mismatch. */
  private useExistingServer(
    existing: ServerLock,
    replacedProcesses: Set<NodeChildProcess.ChildProcess>,
  ) {
    return Effect.gen({ self: this }, function* () {
      if (existing.version !== app.getVersion()) {
        console.log(
          `[server-manager] Version mismatch: running=${existing.version}, expected=${app.getVersion()}, replacing`,
        );
        const replacedProcess = this.serverProcess;
        yield* this.forceReplaceEffect();
        if (replacedProcess) replacedProcesses.add(replacedProcess);
        return null;
      }
      const ownsExistingServer =
        this.ownedServerIdentity !== null &&
        sameOwnedServerIdentity(existing, this.ownedServerIdentity);
      if (!ownsExistingServer) {
        this.clearOwnedServer();
        this.detachServerProcess();
      }
      this._port = existing.port;
      this._authToken = existing.authToken;
      this._ipcPath = existing.ipcPath;
      this._reusedExisting = !ownsExistingServer;
      this.launch?.healthy(this._reusedExisting ? "reused" : "spawned");
      return { port: this._port, authToken: this._authToken };
    });
  }

  /** Find a port, spawn the child, and retain the server lock identity. */
  private startNewServer() {
    return Effect.gen({ self: this }, function* () {
      this._port = yield* Effect.tryPromise({
        try: () => this.findStartupPort(),
        catch: (cause) => new ServerProcessStartFailed({ cause }),
      });
      this.startupId = NodeCrypto.randomUUID();
      this.serverExitCode = null;
      const launchId = this.launchServerSpawned ? undefined : this.launch?.launchId;
      this.launchServerSpawned = true;
      const paths = yield* resolveServerPathsEffect(this.platform);
      // The quit can arrive while port or binary resolution is pending.
      if (this.startCancelled) {
        return yield* Effect.fail(new ServerProcessStartFailed({
          cause: new Error("Server start was cancelled because the app is quitting"),
        }));
      }
      // Keep acquisition and failure cleanup registration atomic; readiness remains interruptible.
      return yield* Effect.uninterruptibleMask((restore) => Effect.gen({ self: this }, function* () {
        const scope = Scope.makeUnsafe();
        let generation = 0;
        let unregister = () => {};
        const spawned = yield* Effect.acquireRelease(
          Effect.try({
            try: () => {
              const spawned = spawnServerProcess(this._port, this.platform, this.startupId, launchId, paths);
              generation = this.assignServerProcess(spawned.child);
              this.supervisionScope = scope;
              unregister = this.registerSpawnedServer(spawned.child, generation);
              return spawned;
            },
            catch: (cause) => new ServerProcessStartFailed({ cause }),
          }),
          (spawned) => Effect.sync(() => {
            unregister();
            this.plannedExitProcesses.delete(spawned.child);
            spawned.stderrStream?.end();
            if (this.serverProcess === spawned.child && this.serverProcessGeneration === generation) {
              this.serverProcessGeneration += 1;
              this.serverProcess = null;
              this.supervisionScope = null;
            }
          }),
        ).pipe(Scope.provide(scope));
        const ready = Effect.gen({ self: this }, function* () {
          this.reportSpawned();
          this.launch?.mark("serverSpawned");
          yield* this.waitForReady(SERVER_STARTUP_TIMEOUT_MS);
          this.launch?.healthy("spawned");
          const lock = yield* readServerLockWithRetryEffect(
            lockFilePath(getMcodeDir()),
            LOCK_READ_ATTEMPTS,
            LOCK_READ_INTERVAL_MS,
            LOCK_READ_TIMEOUT_MS,
          );
          yield* Effect.try({
            try: () => this.applyOwnedServerLock(lock, spawned.child, generation),
            catch: (cause) => new ServerLockInvalid({ cause }),
          });
          return { port: this._port, authToken: this._authToken };
        });
        return yield* restore(ready).pipe(
          Effect.catchTags({
            ServerReadinessFailed: (error) => this.failStartup(error, spawned.child, generation),
            ServerLockInvalid: (error) => this.failStartup(error, spawned.child, generation),
          }),
          Effect.onExit((exit) => Exit.isFailure(exit)
            ? Effect.gen({ self: this }, function* () {
              // Interruption and defects bypass typed failure handlers.
              if (Cause.hasInterrupts(exit.cause) || Cause.hasDies(exit.cause)) {
                yield* Effect.try({
                  try: () => this.killAsPlannedExit(spawned.child),
                  catch: (cause) => new ServerShutdownFailed({ cause }),
                });
              }
            }).pipe(Effect.ensuring(Scope.close(scope, Exit.void)))
            : Effect.void),
        );
      }));
    });
  }

  private failStartup(error: ServerReadinessFailed | ServerLockInvalid, child: NodeChildProcess.ChildProcess, generation: number) {
    return Effect.gen({ self: this }, function* () {
      yield* Effect.try({
        try: () => this.stopFailedStartup(child, generation),
        catch: (stopError) => {
          const startupError = error.cause;
          const startupMessage = startupError instanceof Error ? startupError.message : String(startupError);
          const stopMessage = stopError instanceof Error ? stopError.message : String(stopError);
          return new ServerShutdownFailed({ cause: new AggregateError(
            [startupError, stopError],
            `${startupMessage}\n\n${stopMessage}. The server may still be running.`,
          ) });
        },
      });
      return yield* Effect.fail(error);
    });
  }

  /** Prefer the previous valid port before scanning the bounded mode port band. */
  private async findStartupPort(): Promise<number> {
    const preferredPort = readPreferredPort(
      lockFilePath(getMcodeDir()),
      PORT_MIN,
      PORT_MAX,
    );
    if (preferredPort === null) return findAvailablePort(PORT_MIN, PORT_MAX, this.runner);
    try {
      return await findAvailablePort(preferredPort, preferredPort + 1, this.runner);
    } catch {
      return findAvailablePort(PORT_MIN, PORT_MAX, this.runner);
    }
  }

  /** Register cleanup, stderr flushing, and unexpected-exit handling for a child. */
  private registerSpawnedServer(
    child: NodeChildProcess.ChildProcess,
    generation: number,
  ): () => void {
    return attachServerExitHandler({
      child,
      // The supervision scope owns the parent log handle, including exit cleanup.
      stderrStream: undefined,
      plannedExitProcesses: this.plannedExitProcesses,
      isCurrentProcess: () =>
        this.serverProcess === child &&
        this.serverProcessGeneration === generation,
      clearCurrentProcess: () => {
        this.detachServerProcess();
      },
      onChildExit: (code) => {
        if (this.serverProcess === child && this.serverProcessGeneration === generation) {
          this.serverExitCode = code;
        }
        this.releaseOwnedServerProcess(child);
      },
      onUnexpectedExit: (code) => this.onUnexpectedExit?.(code),
    });
  }

  /** Release references and stop the child when startup fails. */
  private stopFailedStartup(
    child: NodeChildProcess.ChildProcess,
    generation: number,
  ): void {
    if (
      this.serverProcess !== child ||
      this.serverProcessGeneration !== generation
    ) {
      return;
    }
    this.killAsPlannedExit(child);
    this.detachServerProcess();
  }

  /** Apply the lock data written by a newly ready server. */
  private applyOwnedServerLock(
    lock: ServerLock,
    child: NodeChildProcess.ChildProcess,
    generation: number,
  ): void {
    if (!this.isSpawnedChildCurrentAndLive(child, generation)) {
      throw new Error("Server process exited before lock application");
    }
    if (!this.matchesSpawnedServerLock(lock, child)) {
      throw new Error("Server lock does not match the spawned server process");
    }
    this._authToken = lock.authToken;
    this._ipcPath = lock.ipcPath;
    this._reusedExisting = false;
    this.ownedServerIdentity = {
      pid: lock.pid,
      startedAt: lock.startedAt,
      authToken: lock.authToken,
    };
    this.ownedServerProcess = child;
  }

  /** Return whether a spawned child is the live process assigned to this generation. */
  private isSpawnedChildCurrentAndLive(
    child: NodeChildProcess.ChildProcess,
    generation: number,
  ): boolean {
    return (
      this.serverProcess === child &&
      this.serverProcessGeneration === generation &&
      child.exitCode === null &&
      child.signalCode === null
    );
  }

  /** Return whether a lock proves that this exact spawned child reached readiness. */
  private matchesSpawnedServerLock(
    lock: ServerLock,
    child: NodeChildProcess.ChildProcess,
  ): boolean {
    return (
      child.pid === lock.pid &&
      lock.port === this._port &&
      lock.version === app.getVersion() &&
      isPortInRange(lock.port, PORT_MIN, PORT_MAX)
    );
  }

  /** Assign a generation to a newly spawned child before attaching its exit handler. */
  private assignServerProcess(child: NodeChildProcess.ChildProcess): number {
    this.detachServerProcess();
    this.serverProcess = child;
    return this.serverProcessGeneration;
  }

  /** Detach the active child so delayed exits cannot affect a newer server generation. */
  private detachServerProcess(): void {
    const scope = this.supervisionScope;
    this.supervisionScope = null;
    this.serverProcessGeneration += 1;
    this.serverProcess = null;
    if (scope) void runServerOperation(Scope.close(scope, Exit.void), this.runner);
  }

  /** Forget ownership when the lock no longer identifies this manager's child. */
  private clearOwnedServer(): void {
    this.ownedServerIdentity = null;
    this.ownedServerProcess = null;
  }

  /** Release force-stop authority when the original owned child exits. */
  private releaseOwnedServerProcess(child: NodeChildProcess.ChildProcess): void {
    if (this.ownedServerProcess !== child) return;
    this.ownedServerProcess = null;
  }

  /** Return the live owned child that authorizes a forced process-tree stop. */
  private currentOwnedProcess(): NodeChildProcess.ChildProcess | null {
    const child = this.ownedServerProcess;
    if (
      !child ||
      child.exitCode !== null ||
      child.signalCode !== null
    ) {
      return null;
    }
    return child;
  }

  /** Mark the active child as an intentional stop and return it for failure cleanup. */
  private markCurrentExitAsPlanned(): NodeChildProcess.ChildProcess | null {
    const child = this.serverProcess;
    if (child) this.plannedExitProcesses.add(child);
    return child;
  }

  /** Clear a planned-exit marker after the replacement operation fails. */
  private clearPlannedExit(child: NodeChildProcess.ChildProcess | null): void {
    if (child) this.plannedExitProcesses.delete(child);
  }

  /** Clear markers retained only while a version-replacement startup is pending. */
  private clearPlannedExits(processes: Set<NodeChildProcess.ChildProcess>): void {
    for (const child of processes) this.plannedExitProcesses.delete(child);
  }

  /** Poll the server health endpoint until it becomes ready or its child exits. */
  private waitForReady(timeoutMs: number) {
    return Effect.gen({ self: this }, function* () {
      const deadline = Date.now() + timeoutMs;
      let nextProgressRead = 0;
      while (Date.now() < deadline) {
        if (!this.serverProcess) return yield* Effect.fail(new ServerReadinessFailed({ cause: this.createStartupFailureError() }));
        if (Date.now() >= nextProgressRead) {
          nextProgressRead = Date.now() + 100;
          const work = readStartupWork(getMcodeDir(), this.startupId);
          if (work) this.onStartupEvent?.({ type: "work", startupId: this.startupId, work });
        }
        if (yield* Effect.tryPromise({
          try: () => this.isHealthy(),
          catch: (cause) => new ServerReadinessFailed({ cause }),
        })) return;
        yield* Effect.sleep(HEALTH_POLL_INTERVAL);
      }
      return yield* Effect.fail(new ServerReadinessFailed({ cause: this.createStartupTimeoutError(timeoutMs) }));
    });
  }

  private createStartupFailureError(): Error {
    const refusal = readStartupRefusal(getMcodeDir(), this.startupId);
    if (refusal) return new ServerStartupRefusedError(refusal);
    if (this.serverExitCode === STARTUP_DISK_FULL_EXIT_CODE) {
      return diskFullRefusalError("The disk was too full for Mcode to record how much space the update needs.");
    }
    const logExcerpt = this.readServerLogTail();
    return new Error(
      "Server process exited before becoming ready." +
        (logExcerpt
          ? `\n\nServer log:\n${logExcerpt}`
          : "\nNo server log available."),
    );
  }

  /** Create an error for a child that does not become ready before its deadline. */
  private createStartupTimeoutError(timeoutMs: number): Error {
    const logExcerpt = this.readServerLogTail();
    return new Error(
      `Server did not become ready within ${timeoutMs / 1000}s on port ${this._port}.` +
        (logExcerpt ? `\n\nServer log:\n${logExcerpt}` : ""),
    );
  }

  /** Read the final stderr log lines for an unsuccessful packaged startup. */
  private readServerLogTail(): string {
    try {
      if (!NodeFS.existsSync(SERVER_LOG_PATH)) return "";
      return serverLogTail(NodeFS.readFileSync(SERVER_LOG_PATH, "utf-8"));
    } catch {
      return "";
    }
  }
}
