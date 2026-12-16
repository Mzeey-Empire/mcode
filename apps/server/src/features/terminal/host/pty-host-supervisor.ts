import type { TerminalPlatform } from "@mcode/contracts/models/terminal";
import * as NodeBuffer from "node:buffer";
import * as NodeCrypto from "node:crypto";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { killProcessTree } from "../../../runtime/process/containment/process-kill.js";
import { sharedContainmentPolling } from "../../../runtime/process/containment/containment-polling.js";
import {
  type PtyHostCleanupLedgerStore,
  type PtyHostCleanupRecord,
} from "../cleanup/terminal-cleanup-ledger.js";
import { reapPtyHostCleanupRecords } from "../cleanup/reap-orphaned-terminals.js";
import type {
  PtyHostAdapter,
  PtyHostClose,
  PtyHostCreate,
  PtyHostDiagnostics,
  PtyHostHealth,
  PtyHostRoute,
  PtyHostRunning,
  TerminalDataChannel,
} from "./pty-host-adapter.js";
import {
  PTY_HOST_HEARTBEAT_INTERVAL_MS,
  parsePtyHostEvent,
  PtyHostServerMessageSchema,
  type PtyHostEvent,
  type PtyHostServerMessage,
} from "./pty-host-protocol.js";
import { reapPosixProcessSession } from "./posix-process-scope.js";
import { nodePlatformForTerminal } from "../terminal-platform.js";

import { PTY_HOST_SHUTDOWN_DEADLINE_MS } from "@mcode/shared/node/shutdown-deadlines";

const STARTUP_TIMEOUT_MS = 5_000;
const REPLACEMENT_DELAY_MS = 250;
const HEARTBEAT_DEGRADED_MS = 5_000;
const HEARTBEAT_UNHEALTHY_MS = 10_000;
const OPERATION_TIMEOUT_MS = 5_000;
const CREATE_TIMEOUT_MS = 15_000;
const MAX_IPC_QUEUE_BYTES = 1_048_576;
const CONTAINMENT_SETTLE_TIMEOUT_MS = 500;

/** Minimal child-process surface used by the PTY host supervisor. */
export interface PtyHostChild {
  readonly pid?: number;
  readonly connected: boolean;
  send(
    message: PtyHostServerMessage,
    callback?: (error: Error | null) => void,
  ): boolean;
  kill(signal?: NodeJS.Signals): boolean;
  disposeProcess?(): void;
  disposeContainment?(): void;
  on(event: "message", listener: (message: unknown) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  on(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
  once(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
  removeAllListeners(): this;
}

/**
 * The one sender of each routed session's input, resize and close: it stamps
 * commandSeq and closeSeq in arrival order. The terminal I/O worker is the
 * production channel; lifecycle (pending closes, health) stays with the supervisor.
 */
export interface PtyHostCommandChannel extends TerminalDataChannel {
  route(route: PtyHostRoute): Promise<void>;
  unroute(ptyId: string, hostSessionId: string): void;
  input(ptyId: string, data: string): Promise<void>;
  resize(ptyId: string, cols: number, rows: number): Promise<void>;
  /** Resolves once the stamped close is handed to the host. */
  close(input: PtyHostClose): Promise<void>;
}

/** Construction options for a supervised PTY host. */
export interface PtyHostSupervisorOptions {
  readonly scope?: Scope.Scope;
  readonly platform: TerminalPlatform;
  /** Spawns the host for one generation; the command channel finds hosts by it. */
  readonly spawnHost: (hostGeneration: string) => PtyHostChild;
  readonly commands: PtyHostCommandChannel;
  readonly startupTimeoutMs?: number;
  readonly replacementDelayMs?: number;
  readonly heartbeatDegradedMs?: number;
  readonly heartbeatUnhealthyMs?: number;
  readonly cleanupLedger: PtyHostCleanupLedgerStore;
  readonly reapProcessTree?: (record: PtyHostCleanupRecord) => Promise<void>;
  readonly operationTimeoutMs?: number;
  readonly shutdownTimeoutMs?: number;
}

type SupervisorState =
  "stopped" | "starting" | "healthy" | "degraded" | "unhealthy";

interface PendingCreate {
  readonly resolve: (running: PtyHostRunning) => void;
  readonly reject: (error: Error) => void;
  timer: Scope.Closeable;
}

interface PendingClose {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  readonly timer: Scope.Closeable;
}

interface PendingInspection {
  readonly promise: Promise<{ hasChildren: boolean }>;
  readonly resolve: (result: { hasChildren: boolean }) => void;
  readonly reject: (error: Error) => void;
  readonly timer: Scope.Closeable;
}

/** Server-runtime owner of terminal host supervisors. */
export class PtyHostSupervisors extends Context.Service<PtyHostSupervisors, Scope.Scope>()("@mcode/server/PtyHostSupervisors") {}

/** Closes terminal host resources when the existing server runtime closes. */
export const PtyHostSupervisorsLive = Layer.effect(PtyHostSupervisors, Effect.scope);

/** Supervises one versioned PTY host and permits one bounded replacement. */
export class PtyHostSupervisor implements PtyHostAdapter {
  private child: PtyHostChild | null = null;
  private generation = 0n;
  private state: SupervisorState = "stopped";
  private readyObserved = false;
  private heartbeatObserved = false;
  private lastHeartbeatAtMs: number | null = null;
  private lastHeartbeatReceivedAtMs: number | null = null;
  private heartbeatQueueBytes = 0;
  private heartbeatRssBytes = "0";
  private heartbeatEventLoopLagMs = 0;
  private replacementUsed = false;
  private stopping = false;
  private startupTimer: Scope.Closeable | null = null;
  private heartbeatTimer: Scope.Closeable | null = null;
  private replacementTimer: Scope.Closeable | null = null;
  private readonly scope: Scope.Closeable;
  private generationScope: Scope.Closeable | null = null;
  private outboundBytes = 0;
  private startPromise: Promise<PtyHostHealth> | null = null;
  private resolveStart: ((health: PtyHostHealth) => void) | null = null;
  private rejectStart: ((error: Error) => void) | null = null;
  private readonly listeners = new Set<(event: PtyHostEvent) => void>();
  private readonly pendingCreates = new Map<string, PendingCreate>();
  private readonly pendingCloses = new Map<string, PendingClose>();
  private readonly pendingInspections = new Map<string, PendingInspection>();
  private readonly cleanupLedger: PtyHostCleanupLedgerStore;
  private readonly hostEventTails = new Map<string, Promise<void>>();
  private hostEventBytes = 0;
  private hostEventCount = 0;

  constructor(private readonly options: PtyHostSupervisorOptions) {
    const degradedMs = options.heartbeatDegradedMs ?? HEARTBEAT_DEGRADED_MS;
    const unhealthyMs = options.heartbeatUnhealthyMs ?? HEARTBEAT_UNHEALTHY_MS;
    if (degradedMs < 1 || unhealthyMs <= degradedMs) {
      throw new Error("PTY host heartbeat bounds are invalid");
    }
    this.cleanupLedger = options.cleanupLedger;
    this.scope = options.scope ? Scope.forkUnsafe(options.scope) : Scope.makeUnsafe();
    startBoundary(Scope.addFinalizer(this.scope, Effect.promise(() => this.finishShutdown())));
  }

  /** Starts the initial PTY host generation. */
  start(): Promise<PtyHostHealth> {
    if (this.startPromise) return this.startPromise;
    if (this.state === "unhealthy") {
      // An explicit start after failure opens a new lifecycle with a fresh
      // replacement budget; without it one dead host wedges every later create.
      this.state = "stopped";
      this.replacementUsed = false;
    }
    if (this.state !== "stopped")
      throw new Error("PTY host is already started");
    this.state = "starting";
    return this.trackStart(this.startAfterOrphanRecovery());
  }

  /** Returns the current externally visible host health. */
  health(): PtyHostHealth {
    return {
      hostGeneration: this.generation.toString(),
      state: this.state,
    };
  }

  /** Returns the latest content-free host measurements for diagnostics. */
  diagnostics(): PtyHostDiagnostics {
    return {
      lastHeartbeatMsAgo: this.lastHeartbeatAtMs === null
        ? null
        : Math.min(60_000, Math.max(0, Date.now() - this.lastHeartbeatAtMs)),
      queueBytes: this.heartbeatQueueBytes,
      eventLoopLagMs: this.heartbeatEventLoopLagMs,
      hostRssBytes: this.heartbeatRssBytes,
    };
  }

  /** Resolves when the active generation becomes healthy. */
  whenHealthy(): Promise<PtyHostHealth> {
    if (this.state === "healthy") return Promise.resolve(this.health());
    if (this.startPromise) return this.startPromise;
    return Promise.reject(new Error("PTY host is not started"));
  }

  /** Creates one PTY after host health is established. */
  async create(input: PtyHostCreate): Promise<PtyHostRunning> {
    this.requireHealthyGeneration(input.hostGeneration);
    if (this.pendingCreates.has(input.sessionId)) {
      throw new Error(
        `PTY session create is already pending: ${input.sessionId}`,
      );
    }
    const result = new Promise<PtyHostRunning>((resolve, reject) => {
      const timeoutMs = this.options.operationTimeoutMs ?? CREATE_TIMEOUT_MS;
      const deadline = Date.now() + timeoutMs;
      const rejectCreate = () => {
        this.pendingCreates.delete(input.sessionId);
        reject(new Error(`PTY create exceeded ${timeoutMs}ms`));
      };
      const timer = this.schedule(() => {
        if (Date.now() - deadline > 250) {
          // A late server timer must allow the queued running event to arrive.
          const pending = this.pendingCreates.get(input.sessionId);
          if (pending) pending.timer = this.schedule(rejectCreate, timeoutMs);
          return;
        }
        rejectCreate();
      }, timeoutMs);
      this.pendingCreates.set(input.sessionId, {
        resolve,
        reject,
        timer,
      });
    });
    try {
      this.sendMessage({
        contractVersion: 1,
        kind: "create",
        sessionId: input.sessionId,
        hostGeneration: input.hostGeneration,
        scope: input.launch.scope,
        executable: input.launch.resolvedProfile.executable,
        arguments: [...input.launch.arguments],
        cwd: input.cwd,
        cols: input.cols,
        rows: input.rows,
        env: [...input.protectedEnv],
      });
    } catch (error) {
      const pending = this.pendingCreates.get(input.sessionId);
      if (pending) this.cancelTimer(pending.timer);
      this.pendingCreates.delete(input.sessionId);
      throw error;
    }
    return result;
  }

  /** Terminal output lives with the command channel, in the terminal I/O worker. */
  get terminalData(): TerminalDataChannel {
    return this.options.commands;
  }

  /** Routes a running session's commands through the command channel. */
  route(route: PtyHostRoute): Promise<void> {
    return this.options.commands.route(route);
  }

  /** Stops routing commands to one host session. */
  unroute(ptyId: string, hostSessionId: string): void {
    this.options.commands.unroute(ptyId, hostSessionId);
  }

  /** Sends input through the channel that sequences the routed session. */
  write(ptyId: string, data: string): Promise<void> {
    return this.options.commands.input(ptyId, data);
  }

  /** Sends a resize through the channel that sequences the routed session. */
  resize(ptyId: string, cols: number, rows: number): Promise<void> {
    return this.options.commands.resize(ptyId, cols, rows);
  }

  /** Requests child inspection for one generation-bound PTY session. */
  async inspectChildren(
    sessionId: string,
    hostGeneration: string,
  ): Promise<{ hasChildren: boolean }> {
    this.requireHealthyGeneration(hostGeneration);
    const record = this.cleanupLedger.get(sessionId);
    if (!record || record.hostGeneration !== hostGeneration) {
      throw new Error(`PTY session not found: ${sessionId}`);
    }
    const existing = this.pendingInspections.get(sessionId);
    if (existing) return existing.promise;
    let resolveInspection!: (result: { hasChildren: boolean }) => void;
    let rejectInspection!: (error: Error) => void;
    const promise = new Promise<{ hasChildren: boolean }>((resolve, reject) => {
      resolveInspection = resolve;
      rejectInspection = reject;
    });
    const timer = this.schedule(() => {
      this.pendingInspections.delete(sessionId);
      rejectInspection(
        new Error(
          `PTY child inspection exceeded ${this.operationTimeoutMs()}ms`,
        ),
      );
    }, this.operationTimeoutMs());
    this.pendingInspections.set(sessionId, {
      promise,
      resolve: resolveInspection,
      reject: rejectInspection,
      timer,
    });
    try {
      this.sendMessage({
        contractVersion: 1,
        kind: "inspectChildren",
        sessionId,
        hostGeneration,
      });
    } catch (error) {
      this.cancelTimer(timer);
      this.pendingInspections.delete(sessionId);
      throw error;
    }
    return promise;
  }

  /** Sends one ordered close barrier and resolves when the session exits. */
  async close(input: PtyHostClose): Promise<void> {
    this.requireHealthyGeneration(input.hostGeneration);
    const existing = this.pendingCloses.get(input.sessionId);
    if (existing) return existing.promise;
    let resolveClose!: () => void;
    let rejectClose!: (error: Error) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveClose = resolve;
      rejectClose = reject;
    });
    const timer = this.schedule(() => {
      this.pendingCloses.delete(input.sessionId);
      rejectClose(
        new Error(`PTY close exceeded ${this.operationTimeoutMs()}ms`),
      );
    }, this.operationTimeoutMs());
    this.pendingCloses.set(input.sessionId, {
      promise,
      resolve: resolveClose,
      reject: rejectClose,
      timer,
    });
    // The channel stamps closeSeq after the session's earlier commands; the
    // exit event, not the send, settles the close.
    this.options.commands.close(input).catch((error: unknown) => {
      if (this.pendingCloses.get(input.sessionId)?.promise !== promise) return;
      this.cancelTimer(timer);
      this.pendingCloses.delete(input.sessionId);
      rejectClose(error instanceof Error ? error : new Error(String(error)));
    });
    return promise;
  }

  /** Stops the active host without starting a replacement. */
  async shutdown(): Promise<void> {
    this.stopping = true;
    this.clearStartupTimer();
    this.clearHeartbeatTimer();
    if (this.replacementTimer) this.cancelTimer(this.replacementTimer);
    this.replacementTimer = null;
    const child = this.child;
    await this.stopActiveHost(child);
    await runBoundary(Scope.close(this.scope, Exit.void));
  }

  private async finishShutdown(): Promise<void> {
    this.stopping = true;
    this.lastHeartbeatAtMs = null;
    this.lastHeartbeatReceivedAtMs = null;
    this.heartbeatQueueBytes = 0;
    this.heartbeatRssBytes = "0";
    this.heartbeatEventLoopLagMs = 0;
    this.state = "stopped";
    this.startPromise = null;
    this.resolveStart = null;
    this.rejectStart = null;
    this.rejectPending(new Error("PTY host stopped"));
    await Promise.all(this.hostEventTails.values());
    const failures = await this.reapCleanupRecords(this.cleanupLedger.list());
    if (failures.length > 0) {
      throw new AggregateError(failures, "PTY host shutdown cleanup failed");
    }
  }

  private async stopActiveHost(child: PtyHostChild | null): Promise<void> {
    if (!child?.connected || this.generation === 0n) return;
    let resolveExit!: () => void;
    const exited = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    child.once("exit", resolveExit);
    try {
      this.sendMessage({
        contractVersion: 1,
        kind: "shutdown",
        hostGeneration: this.generation.toString(),
        reason: "app-shutdown",
      });
    } catch {
      child.kill("SIGKILL");
    }
    const timeout = this.schedule(
      resolveExit,
      this.options.shutdownTimeoutMs ?? PTY_HOST_SHUTDOWN_DEADLINE_MS,
    );
    // Closing the runtime during graceful shutdown must also release the exit wait.
    startBoundary(Scope.addFinalizer(timeout, Effect.sync(resolveExit)));
    await exited;
    this.cancelTimer(timeout);
  }

  /** Subscribes to validated events from every supervised generation. */
  subscribe(listener: (event: PtyHostEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private spawnGeneration(): Promise<PtyHostHealth> {
    this.generation += 1n;
    this.state = "starting";
    this.readyObserved = false;
    this.heartbeatObserved = false;
    const generation = this.generation.toString();
    let child: PtyHostChild;
    try {
      child = this.options.spawnHost(generation);
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
    this.child = child;
    this.generationScope = Scope.forkUnsafe(this.scope);
    startBoundary(Effect.acquireRelease(
      Effect.sync(() => {
        child.on("message", (message) => this.handleMessage(child, generation, message));
        child.on("error", (error) => this.handleHostFailure(child, error));
        child.on("exit", () => this.handleHostFailure(child, new Error("PTY host process exited")));
        return child;
      }),
      (host) => Effect.sync(() => {
        host.removeAllListeners();
        // A failed IPC channel can disconnect while its host process is still alive.
        if (host.disposeProcess) host.disposeProcess();
        else if (!this.stopping || host.connected) host.kill("SIGKILL");
        host.disposeContainment?.();
        if (this.child !== host) return;
        this.child = null;
        this.clearStartupTimer();
        this.clearHeartbeatTimer();
        const error = new Error("PTY host stopped");
        this.rejectStart?.(error);
        this.rejectPending(error);
      }),
    ).pipe(Scope.provide(this.generationScope)));

    const promise = new Promise<PtyHostHealth>((resolve, reject) => {
      this.resolveStart = resolve;
      this.rejectStart = reject;
    });
    const startupTimeoutMs = this.options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS;
    const startupDeadline = Date.now() + startupTimeoutMs;
    const failStartup = () => {
      if (child !== this.child || this.state !== "starting") return;
      this.handleHostFailure(child, new Error(`PTY host startup exceeded ${startupTimeoutMs}ms`));
    };
    this.startupTimer = this.schedule(() => {
      if (Date.now() - startupDeadline > 250) {
        // Give an already ready host one second to deliver its queued event.
        this.startupTimer = this.schedule(failStartup, 1_000);
        return;
      }
      failStartup();
    }, startupTimeoutMs);
    try {
      this.sendMessage({
        contractVersion: 1,
        kind: "handshake",
        requestedGeneration: generation,
        platform: this.options.platform,
      });
    } catch (error) {
      this.handleHostFailure(
        child,
        error instanceof Error ? error : new Error(String(error)),
      );
    }
    return promise;
  }

  private handleMessage(
    child: PtyHostChild,
    generation: string,
    value: unknown,
  ): void {
    if (child !== this.child) return;
    const event = this.parseHostEvent(child, generation, value);
    if (!event) return;
    this.observeHostEvent(child, generation, event);
    const lane = "sessionId" in event && event.sessionId ? event.sessionId : "host";
    const key = `${generation}:${lane}`;
    const previous = this.hostEventTails.get(key);
    if (!previous && event.kind !== "running" && event.kind !== "exit") {
      this.deliverUnfencedHostEvent(child, event);
      return;
    }
    this.queueHostEvent(child, event, key, previous ?? Promise.resolve());
  }

  private deliverUnfencedHostEvent(child: PtyHostChild, event: PtyHostEvent): void {
    try {
      this.publishCommittedHostEvent(event);
    } catch (error) {
      this.handleHostFailure(child, error instanceof Error ? error : new Error(String(error)));
    }
  }

  private queueHostEvent(child: PtyHostChild, event: PtyHostEvent, key: string, previous: Promise<void>): void {
    const bytes = NodeBuffer.Buffer.byteLength(JSON.stringify(event), "utf8");
    if (this.hostEventBytes + bytes > MAX_IPC_QUEUE_BYTES || this.hostEventCount >= 4096) {
      this.handleHostFailure(child, new Error("PTY host event queue exceeded its retention limit"));
      return;
    }
    this.hostEventBytes += bytes;
    this.hostEventCount += 1;
    // A session's running commit orders its own output, while peer sessions keep streaming.
    const pending = previous.then(async () => {
      if (child !== this.child) return;
      if (event.kind === "running" && !await this.handleRunningEvent(child, event)) return;
      if (event.kind === "exit") await this.handleExitEvent(event);
      if (child !== this.child) return;
      this.publishCommittedHostEvent(event);
      if (this.hostEventTails.get(key) === pending) this.hostEventTails.delete(key);
      this.acknowledgeHostEvent(event);
    }).catch((error: unknown) => {
      this.handleHostFailure(child, error instanceof Error ? error : new Error(String(error)));
    }).finally(() => {
      this.hostEventBytes -= bytes;
      this.hostEventCount -= 1;
      if (this.hostEventTails.get(key) === pending) this.hostEventTails.delete(key);
    });
    this.hostEventTails.set(key, pending);
  }

  private publishCommittedHostEvent(event: PtyHostEvent): void {
    if (event.kind === "children") this.handleChildrenEvent(event);
    if (event.kind === "failure") this.rejectPending(new Error(event.code));
    this.publish(event);
    this.markHealthyWhenReady();
  }

  private parseHostEvent(
    child: PtyHostChild,
    generation: string,
    value: unknown,
  ): PtyHostEvent | null {
    try {
      return parsePtyHostEvent(value, generation);
    } catch (error) {
      this.handleHostFailure(child, error instanceof Error ? error : new Error(String(error)));
      return null;
    }
  }

  private observeHostEvent(child: PtyHostChild, generation: string, event: PtyHostEvent): void {
    if (event.kind === "ready") this.readyObserved = true;
    if (event.kind !== "heartbeat") return;
    this.heartbeatObserved = true;
    const receivedAtMs = Date.now();
    this.heartbeatEventLoopLagMs = this.lastHeartbeatReceivedAtMs === null
      ? 0
      : Math.max(0, receivedAtMs - this.lastHeartbeatReceivedAtMs - PTY_HOST_HEARTBEAT_INTERVAL_MS);
    this.lastHeartbeatReceivedAtMs = receivedAtMs;
    this.lastHeartbeatAtMs = receivedAtMs;
    this.heartbeatQueueBytes = event.queueBytes;
    this.heartbeatRssBytes = event.rssBytes;
    if (this.state === "degraded") this.state = "healthy";
    this.armHeartbeatWatchdog(child, generation);
  }

  private async handleRunningEvent(
    child: PtyHostChild,
    event: Extract<PtyHostEvent, { kind: "running" }>,
  ): Promise<boolean> {
    try {
      await this.cleanupLedger.record({
        sessionId: event.sessionId,
        hostGeneration: event.hostGeneration,
        rootPid: event.rootPid,
        processGroupId: event.processGroupId,
        containment: event.containment,
      });
    } catch (error) {
      this.handleHostFailure(child, error instanceof Error ? error : new Error(String(error)));
      return false;
    }
    if (child !== this.child) return false;
    const pending = this.pendingCreates.get(event.sessionId);
    if (!pending) {
      try {
        this.sendMessage({
          contractVersion: 1,
          kind: "close",
          sessionId: event.sessionId,
          hostGeneration: event.hostGeneration,
          closeSeq: "1",
          reason: "scope-reset",
        });
      } catch (error) {
        this.handleHostFailure(child, error instanceof Error ? error : new Error(String(error)));
      }
      return false;
    }
    return true;
  }

  private async handleExitEvent(event: Extract<PtyHostEvent, { kind: "exit" }>): Promise<void> {
    await this.cleanupLedger.remove(event.sessionId, event.hostGeneration);
    this.rejectPendingInspectionForExit(event.sessionId);
  }

  private acknowledgeHostEvent(event: PtyHostEvent): void {
    if (event.kind === "running") {
      const pending = this.pendingCreates.get(event.sessionId);
      if (!pending) return;
      this.cancelTimer(pending.timer);
      this.pendingCreates.delete(event.sessionId);
      pending.resolve({ sessionId: event.sessionId, hostGeneration: event.hostGeneration, state: "running", containment: event.containment });
      return;
    }
    if (event.kind !== "exit") return;
    const pending = this.pendingCloses.get(event.sessionId);
    if (!pending) return;
    this.cancelTimer(pending.timer);
    pending.resolve();
    this.pendingCloses.delete(event.sessionId);
  }

  private rejectPendingInspectionForExit(sessionId: string): void {
    const pending = this.pendingInspections.get(sessionId);
    if (!pending) return;
    this.cancelTimer(pending.timer);
    pending.reject(new Error(`PTY session exited during child inspection: ${sessionId}`));
    this.pendingInspections.delete(sessionId);
  }

  private handleChildrenEvent(event: Extract<PtyHostEvent, { kind: "children" }>): void {
    const pending = this.pendingInspections.get(event.sessionId);
    if (!pending) return;
    this.cancelTimer(pending.timer);
    pending.resolve({ hasChildren: event.hasChildren });
    this.pendingInspections.delete(event.sessionId);
  }

  private markHealthyWhenReady(): void {
    if (!this.readyObserved || !this.heartbeatObserved || this.state !== "starting") return;
    this.state = "healthy";
    this.clearStartupTimer();
    this.resolveStart?.(this.health());
    this.resolveStart = null;
    this.rejectStart = null;
  }

  private handleHostFailure(child: PtyHostChild, error: Error): void {
    if (child !== this.child || this.stopping) return;
    const canReplace = this.state === "healthy" || this.state === "degraded";
    this.outboundBytes = 0;
    this.lastHeartbeatAtMs = null;
    this.lastHeartbeatReceivedAtMs = null;
    this.heartbeatQueueBytes = 0;
    this.heartbeatRssBytes = "0";
    this.heartbeatEventLoopLagMs = 0;
    this.clearStartupTimer();
    this.clearHeartbeatTimer();
    this.rejectStart?.(error);
    this.rejectPending(error);
    if (this.generationScope) startBoundary(Scope.close(this.generationScope, Exit.void));
    this.generationScope = null;
    this.rejectStart = null;
    this.resolveStart = null;
    this.startPromise = null;
    this.state = "unhealthy";
    this.publish({
      contractVersion: 1,
      kind: "failure",
      hostGeneration: this.generation.toString(),
      boundary: "shutdown",
      recoverable: canReplace && !this.replacementUsed,
      code: "HOST_UNHEALTHY",
    });
    if (!canReplace || this.replacementUsed) return;
    this.replacementUsed = true;
    const failedGeneration = this.generation.toString();
    this.replacementTimer = this.schedule(async () => {
      this.replacementTimer = null;
      // A manual start() takes over recovery; only proceed while still unhealthy.
      if (this.stopping || this.child || this.state !== "unhealthy") return;
      await Promise.all(this.hostEventTails.values());
      const records = this.cleanupLedger.forGeneration(failedGeneration);
      const failures = await this.reapCleanupRecords(records);
      if (failures.length > 0) {
        this.publish({
          contractVersion: 1,
          kind: "failure",
          hostGeneration: failedGeneration,
          boundary: "shutdown",
          recoverable: false,
          code: "HOST_UNHEALTHY",
        });
        return;
      }
      // The reap awaited: a manual start() may be mid-spawn on the new state.
      if (this.stopping || this.child || this.state !== "unhealthy") return;
      this.trackStart(this.spawnGeneration());
    }, this.options.replacementDelayMs ?? REPLACEMENT_DELAY_MS, this.scope);
  }

  private trackStart(promise: Promise<PtyHostHealth>): Promise<PtyHostHealth> {
    this.startPromise = promise;
    void promise.catch(() => {
      if (this.startPromise !== promise) return;
      this.startPromise = null;
      if (this.state === "starting") this.state = "unhealthy";
    });
    return promise;
  }

  private sendMessage(value: PtyHostServerMessage): void {
    const child = this.child;
    if (!child?.connected) throw new Error("PTY host channel is unavailable");
    const message = PtyHostServerMessageSchema().parse(value);
    const messageBytes = NodeBuffer.Buffer.byteLength(JSON.stringify(message), "utf8");
    if (this.outboundBytes + messageBytes > MAX_IPC_QUEUE_BYTES) {
      throw new Error("PTY host channel queue exceeds 1 MiB");
    }
    this.outboundBytes += messageBytes;
    try {
      child.send(message, (error) => {
        this.outboundBytes = Math.max(0, this.outboundBytes - messageBytes);
        if (error) this.handleHostFailure(child, error);
      });
    } catch (error) {
      this.outboundBytes = Math.max(0, this.outboundBytes - messageBytes);
      throw error;
    }
  }

  private requireHealthyGeneration(hostGeneration: string): void {
    if (this.state !== "healthy") throw new Error("PTY host is unhealthy");
    if (hostGeneration !== this.generation.toString())
      throw new Error("PTY host generation is stale");
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pendingCreates.values()) {
      this.cancelTimer(pending.timer);
      pending.reject(error);
    }
    this.pendingCreates.clear();
    for (const pending of this.pendingCloses.values()) {
      this.cancelTimer(pending.timer);
      pending.reject(error);
    }
    this.pendingCloses.clear();
    for (const pending of this.pendingInspections.values()) {
      this.cancelTimer(pending.timer);
      pending.reject(error);
    }
    this.pendingInspections.clear();
  }

  private operationTimeoutMs(): number {
    return this.options.operationTimeoutMs ?? OPERATION_TIMEOUT_MS;
  }

  private async reapProcessTree(
    record: PtyHostCleanupRecord,
  ): Promise<void> {
    if (this.options.platform !== "windows") {
      if (record.containment !== "process-group") {
        throw new Error("POSIX PTY cleanup record has invalid containment");
      }
      await reapPosixProcessSession(
        record.rootPid,
        record.processGroupId,
      );
      return;
    }
    if (
      record.containment !== "job-object" ||
      record.processGroupId !== `job-${record.rootPid}`
    ) {
      throw new Error("Windows PTY cleanup record has invalid containment");
    }
    const deadline = Date.now() + CONTAINMENT_SETTLE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (!this.isProcessAlive(record.rootPid)) return;
      await sharedContainmentPolling().sleep(20);
    }
    if (this.isProcessAlive(record.rootPid)) {
      await killProcessTree(record.rootPid, {
        platform: nodePlatformForTerminal(this.options.platform),
      });
    }
  }

  private async startAfterOrphanRecovery(): Promise<PtyHostHealth> {
    const records = this.cleanupLedger.list();
    const failures = await this.reapCleanupRecords(records);
    if (failures.length > 0) {
      this.state = "unhealthy";
      throw new AggregateError(
        failures,
        "PTY host startup orphan cleanup failed",
      );
    }
    if (this.stopping) {
      this.state = "stopped";
      throw new Error("PTY host stopped during startup cleanup");
    }
    return this.spawnGeneration();
  }

  private reapCleanupRecords(
    records: readonly PtyHostCleanupRecord[],
  ): Promise<unknown[]> {
    const reap =
      this.options.reapProcessTree ??
      ((record: PtyHostCleanupRecord) => this.reapProcessTree(record));
    return reapPtyHostCleanupRecords(
      this.cleanupLedger,
      records,
      reap,
    );
  }

  private isProcessAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw error;
    }
  }

  private clearStartupTimer(): void {
    if (!this.startupTimer) return;
    this.cancelTimer(this.startupTimer);
    this.startupTimer = null;
  }

  private armHeartbeatWatchdog(child: PtyHostChild, generation: string): void {
    this.clearHeartbeatTimer();
    const degradedMs =
      this.options.heartbeatDegradedMs ?? HEARTBEAT_DEGRADED_MS;
    const unhealthyMs =
      this.options.heartbeatUnhealthyMs ?? HEARTBEAT_UNHEALTHY_MS;
    this.heartbeatTimer = this.schedule(() => {
      if (child !== this.child || this.state !== "healthy") return;
      this.state = "degraded";
      try {
        this.sendMessage({
          contractVersion: 1,
          kind: "probe",
          hostGeneration: generation,
          nonce: NodeCrypto.randomUUID(),
        });
      } catch (error) {
        this.handleHostFailure(
          child,
          error instanceof Error ? error : new Error(String(error)),
        );
        return;
      }
      const probeTimeoutMs = unhealthyMs - degradedMs;
      const probeDeadline = Date.now() + probeTimeoutMs;
      const failHeartbeat = () => {
        if (child !== this.child || this.state !== "degraded") return;
        this.handleHostFailure(child, new Error(`PTY host heartbeat exceeded ${unhealthyMs}ms`));
      };
      this.heartbeatTimer = this.schedule(() => {
        if (Date.now() - probeDeadline > 250) {
          // Give the host's queued reply one second after a stalled server timer.
          this.heartbeatTimer = this.schedule(failHeartbeat, 1_000);
          return;
        }
        failHeartbeat();
      }, probeTimeoutMs);
    }, degradedMs);
  }

  private clearHeartbeatTimer(): void {
    if (!this.heartbeatTimer) return;
    this.cancelTimer(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  private publish(event: PtyHostEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private schedule(callback: () => void, delay: number, owner = this.generationScope ?? this.scope): Scope.Closeable {
    const scope = Scope.forkUnsafe(owner);
    // Existing supervisor tests advance Node's fake timers; the scope owns their cancellation.
    startBoundary(Effect.acquireRelease(
      Effect.sync(() => setTimeout(() => {
        this.cancelTimer(scope);
        callback();
      }, delay)),
      (timer) => Effect.sync(() => clearTimeout(timer)),
    ).pipe(Scope.provide(scope)));
    return scope;
  }

  private cancelTimer(scope: Scope.Closeable): void {
    startBoundary(Scope.close(scope, Exit.void));
  }
}
