/**
 * Agent session orchestration service.
 * Manages sending messages to AI providers, tracking active sessions,
 * and forwarding agent events to the push broadcaster.
 * Extracted from apps/desktop/src/main/app-state.ts.
 */

import * as NodeCrypto from "node:crypto";
import { Cause, Effect, Exit, Fiber, Result } from "effect";
import { injectable, inject, delay } from "tsyringe";
import { logger } from "@mcode/shared";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { AgentResources } from "../composition/agent-resources.js";
import { diag } from "@mcode/shared/diagnostics";
import { SessionOccupancyRegistry } from "../../session-occupancy/session-occupancy-registry.js";
import { AgentEventType } from "@mcode/contracts/events/agent-event";
import { ProviderRuntimeEventSchema, isChildRoutedRuntimeEvent } from "@mcode/contracts/events/provider-runtime-event";
import { providerFailureOutcome } from "@mcode/contracts/models/turn-failure";
import type { ClaudeCanonicalEventRouting, NativeCodexProviderBoundary, NativeCopilotProviderBoundary, NativeAgentProvider, NativeClaudeProviderBoundary, ProviderTurnOpening } from "@mcode/providers";
import { isNativeSessionEvictable, ProviderTurnError } from "@mcode/providers";
import type { Thread } from "@mcode/contracts/models/thread";
import type { TurnRequest, ProviderId } from "@mcode/contracts/providers/interfaces";
import type { AgentEvent } from "@mcode/contracts/events/agent-event";
import type { TurnRuntimeSnapshot, AgentStopResult } from "@mcode/contracts/models/turn-runtime";
import type { ProviderRuntimeEvent } from "@mcode/contracts/events/provider-runtime-event";
import type { TurnFailure } from "@mcode/contracts/models/turn-failure";
import type { TurnStopCause } from "@mcode/contracts/compat/agent-model";
import { TurnFileTracker } from "../turns/turn-file-tracker.js";
import type { WorkspaceEnvironmentAutomaticSetupDispatch } from "../../projects/environment/workspace-environment-service.js";
import { MemoryPressureService, type MemoryPressureSnapshot } from "../../../runtime/memory/memory-pressure-service.js";
import { broadcast } from "../../../application/transport/push.js";
import { publishTurnPersisted } from "../execution/turn-persisted-publication.js";
import { ThreadControlMutationReservationService } from "../../thread-control/index.js";
import { McodeSessionAuthority } from "../../mcode-mcp/index.js";
import { ScopedPreGrantService } from "../permissions/scoped-pre-grant.js";
import { TurnRuntimeRegistry } from "../turns/turn-runtime.js";
import type { TurnOutcome } from "../turns/turn-outcome.js";
import { ProviderEventIngress } from "../../providers/composition/provider-event-ingress.js";
import { NativeProviderRegistry } from "../../providers/composition/provider-resources.js";
import { ExecutionFileEvidenceCoordinator } from "../execution/execution-file-evidence-coordinator.js";
import { sameExecution, type ExecutionIdentity } from "../execution/execution-mailbox-protocol.js";
import { ExecutionReleaseUnderWay } from "../execution/execution-mailbox-owner.js";
import type { ExecutionWorkCommand, ExecutionWorkerResult } from "../execution/execution-worker-handler.js";
import { WorkerOwnedTurnRuntime } from "../execution/worker-owned-turn-runtime.js";
import type { WorkerOwnedProviderEventBatch } from "../../providers/composition/provider-host-ports.js";
import { SnapshotService } from "../../projects/diffs/snapshots/snapshot-service.js";
import { SnapshotRefPins } from "../../projects/diffs/snapshots/snapshot-ref-pins.js";
import type { UnsavedTurnOutcome } from "../canonical/canonical-accepted-progress.js";
import type { DataOnlyParentTurnFinishInput } from "../canonical/canonical-parent-turn-write.js";
import { observedProviderRetries, persistTurnFailure, providerFailureTerminal, type TurnEndingCause } from "../canonical/turn-ending.js";
import { TurnEventPipeline, type TurnLifecycleControl } from "../turns/turn-event-pipeline.js";
import { TurnDiffService } from "../turns/turn-diff-service.js";
import { ProviderSwitchService } from "../turns/provider-switch-service.js";
import { TURN_FEATURE_EFFECTS, TurnFeatureEffects } from "../turns/turn-feature-effects.js";
import { TURN_RUNTIME_PERSISTENCE, type TurnRuntimePersistence } from "../turns/turn-runtime-persistence.js";
import {
  ThreadCreationCoordinator,
  type CreateAndSendCommand,
  type CreateAndSendOptions,
  type CreatedInitialTurn,
} from "../turns/thread-creation-coordinator.js";
import {
  TurnAdmissionDispatchCoordinator,
  isUserSentTurn,
  TURN_ADMISSION_DISPATCH_COORDINATOR,
  type CommandEffectReceipt,
  type PreparedTurnDispatch,
  type RuntimeReleaseCause,
  type SendMessageCommand,
  type ThreadControlLeaseDirective,
  type TurnRuntimeAdmissionAuthority,
  type TurnRuntimeLease,
  type WorkspaceEnvironmentQueuedTurnSubmission,
} from "../turns/turn-admission-dispatch-coordinator.js";
import { AgentRuntimeCommandPort } from "./agent-turn-command-port.js";
import { AgentEventPublicationRegistry } from "./agent-event-publication-registry.js";
import {
  AgentEventPublicationRuntimePort,
} from "./agent-runtime-internal-ports.js";
import { idleRuntime, isActiveRuntimeExecution, isRunningRuntime, ownsStoppedExecution, stopDispatchState } from "./agent-service-helpers.js";
import type { TurnRuntimeEventControl } from "./turn-runtime-event-control.js";
import { TurnSteerRuntimePort, type SteerableTurn } from "../steering/turn-steer-runtime-port.js";
import { isLostProviderStream } from "../events/provider-event-publication.js";
import { TurnAdmissionError, turnAdmissionFailureReason } from "@mcode/shared/turn-admission";
import { TurnLifecycles, type WorkerOwnedTurn } from "./turn-lifecycle.js";
import type { TurnFileEvidenceLedger } from "../execution/turn-file-evidence-ledger.js";

/**
 * Bounded wait for `provider.stopSession` before the turn is force-finalized.
 * Sits above provider-internal cancel bounds (Devin waits 10s before killing
 * its ACP child) so a settled provider still reports graceful cancellation.
 */
const PROVIDER_STOP_SETTLE_TIMEOUT_MS = 15_000;

type TurnDispatchIdentity = Readonly<{
  mutationReservationToken: string;
  generation: number;
}>;

type PreparedStop = {
  threadId: string;
  sessionId: string;
  providerId?: ProviderId;
  reservationToken?: string;
  dispatchState: AgentStopResult["dispatchState"];
  runtime: TurnRuntimeSnapshot;
  stop: TurnStopCause;
};

/** The session a provider stop targets, and the turn whose runtime must still be current to evict it. */
type StopTarget = Pick<PreparedStop, "threadId" | "sessionId" | "providerId" | "runtime">;

type UnsentWorkerTerminal = { outcome: "errored" } | { outcome: "cancelled"; stop: TurnStopCause };

/** Read-only runtime state available to server-owned diagnostics and recovery infrastructure. */
export interface AgentRuntimeAccess {
  /** Thread ids holding an active turn reservation. */
  activeTurnThreadIds(): string[];
  /** Return all active runtime thread identities. */
  activeThreadIds(): string[];
  /** Return immutable runtime snapshots. */
  runtimeSnapshots(): TurnRuntimeSnapshot[];
}

export type { SendMessageCommand } from "../turns/turn-admission-dispatch-coordinator.js";
export type { CreateAndSendCommand } from "../turns/thread-creation-coordinator.js";

/** Orchestrates agent sessions, message sending, and event forwarding. */
@injectable()
export class TurnRuntimeController implements TurnLifecycleControl, TurnRuntimeEventControl {
  private startupFixGuard?: (threadId: string, reserve: () => TurnRuntimeLease) => Promise<TurnRuntimeLease>;

  /** Contain checkout repairs at the reservation boundary shared by every Turn entry point. */
  bindStartupFixGuard(guard: (threadId: string, reserve: () => TurnRuntimeLease) => Promise<TurnRuntimeLease>): void {
    this.startupFixGuard = guard;
  }

  /** Canonical per-thread execution identity and lifecycle authority. */
  private readonly turnRuntime = new TurnRuntimeRegistry();
  private readonly activeSessionIds = new Set<string>();
  private initialized = false;
  /** Set once graceful shutdown begins; the process exits afterward, so it never resets. */
  private shuttingDown = false;
  /** Set by `beginShutdown` only: `stopAll` alone stops running turns without closing admission. */
  private admissionClosed = false;
  /** Callbacks keyed by turn execution that run once that runtime releases its active slot, so follow-up turns can admit. */
  private readonly runtimeReleaseCallbacks = new Map<string, (cause?: RuntimeReleaseCause) => void>();
  private readonly runtimeReleaseListeners = new Set<(threadId: string) => void>();
  private readonly turnDispatchByThread = new Map<
    string,
    {
      /** False once the in-flight `sendTurn` promise has settled (success or throw). */
      sendTurnInFlight: boolean;
      /** True once the provider's sendTurn invocation has begun. */
      dispatchStarted: boolean;
      sessionName: string;
      resolvedProvider: PreparedTurnDispatch["provider"];
      effectiveProvider: ProviderId;
      /** Provider-neutral thread-control activation selected during admission. */
      threadControl: ThreadControlLeaseDirective | null;
      turnRequest: TurnRequest;
      /** Shared mutation token required for every provider dispatch and release. */
      mutationReservationToken: string;
      generation: number;
      commandEffect: CommandEffectReceipt | null;
    }
  >();
  /** Reservation token attached to each active provider turn. */
  private readonly activeMutationReservations = new Map<string, string>();
  /** Single-flight user stop operation per thread. */
  private readonly stopOperationsByThread = new Map<string, Promise<AgentStopResult>>();
  /** Monotonic turn generation per thread, including turns that failed setup. */
  private readonly turnGenerations = new Map<string, number>();
  /** Single ordered pipeline for validated provider envelopes and terminal materialization. */
  private readonly turnEventPipeline: TurnEventPipeline;
  private readonly lifecycles = new TurnLifecycles();
  private fileEvidence?: TurnFileEvidenceLedger;

  /** Bind the application-owned evidence ledger before work admission. */
  bindFileEvidence(ledger: TurnFileEvidenceLedger): void { this.fileEvidence = ledger; }
  constructor(
    @inject(SessionOccupancyRegistry) private readonly occupancy: SessionOccupancyRegistry,
    @inject(TURN_RUNTIME_PERSISTENCE)
    private readonly runtimePersistence: TurnRuntimePersistence,
    @inject("TurnFileTracker")
    private readonly turnFileTracker: TurnFileTracker,
    @inject(TURN_ADMISSION_DISPATCH_COORDINATOR)
    private readonly turnAdmissions: TurnAdmissionDispatchCoordinator,
    @inject(ThreadCreationCoordinator)
    private readonly threadCreation: ThreadCreationCoordinator,
    @inject(NativeProviderRegistry.key)
    private readonly nativeProviders: Pick<typeof NativeProviderRegistry.Service, "resolve" | "resolveAll">,
    @inject(MemoryPressureService)
    private readonly memoryPressureService: MemoryPressureService,
    @inject(ScopedPreGrantService)
    private readonly scopedPreGrant: ScopedPreGrantService,
    @inject(delay(() => McodeSessionAuthority))
    private readonly threadControlMcp: McodeSessionAuthority | undefined,
    @inject(delay(() => ThreadControlMutationReservationService))
    private readonly mutationReservations: ThreadControlMutationReservationService,
    @inject(ProviderEventIngress)
    private readonly providerEventIngress: ProviderEventIngress,
    @inject(TURN_FEATURE_EFFECTS)
    private readonly featureEffects: TurnFeatureEffects,
    @inject(AgentRuntimeCommandPort)
    runtimeCommands: AgentRuntimeCommandPort,
    @inject(AgentEventPublicationRuntimePort)
    publicationRuntime: AgentEventPublicationRuntimePort,
    @inject(AgentEventPublicationRegistry)
    private readonly eventPublication: AgentEventPublicationRegistry,
    @inject(TurnDiffService) turnDiffs: TurnDiffService,
    @inject(TurnSteerRuntimePort) steering: TurnSteerRuntimePort,
    @inject(ProviderSwitchService) providerSwitch: ProviderSwitchService,
    @inject("WorkerOwnedTurnRuntime", { isOptional: true })
    private readonly workerRuntime?: WorkerOwnedTurnRuntime,
    @inject("ExecutionFileEvidenceCoordinator", { isOptional: true })
    private readonly workerFiles?: ExecutionFileEvidenceCoordinator,
    @inject("WorkerTurnSnapshotService", { isOptional: true })
    private readonly snapshots?: SnapshotService,
    // A class token is always constructible, so `isOptional` only takes effect on a string alias.
    @inject("TurnRuntimeSnapshotRefPins", { isOptional: true })
    private readonly pins?: SnapshotRefPins,
    @inject(AgentResources.key, { isOptional: true })
    private readonly resources: typeof AgentResources.Service = AgentResources.make(),
    @inject("EffectRunner", { isOptional: true })
    private readonly effectRunner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {
    this.turnEventPipeline = new TurnEventPipeline(this, {
      publishCommitted: (event) => this.eventPublication.publish(event),
    }, turnDiffs,
      workerRuntime && workerFiles ? {
        ownsFileMutation: (event) => Boolean(workerRuntime.owner.current(event.threadId)?.started),
        capture: (event) => workerFiles.capture(event),
      } : undefined);
    providerSwitch.bindDispatch((command) => this.sendMessage(command));
    runtimeCommands.bind({
      createAndSend: (command, options) => this.createAndSend(command, options),
      sendMessage: (command) => this.sendMessage(command),
      runtimeSnapshots: () => this.runtimeSnapshots(),
    });
    publicationRuntime.bind({
      getCurrentFileEffectTurnId: (threadId) => this.getCurrentFileEffectTurnId(threadId),
      shouldSuppressTurnEnded: (threadId) => this.shouldSuppressTurnEnded(threadId),
      shouldSuppressTurnComplete: (threadId) => this.shouldSuppressTurnComplete(threadId),
    });
    steering.bind({
      runningTurn: (threadId) => this.steerableTurn(threadId),
      recordDelivered: (message) => {
        const progress = this.workerRuntime?.progress;
        if (!progress) return Promise.reject(new Error("Steered messages need the worker-owned turn runtime"));
        return progress.acceptSteeredUserMessage(message);
      },
    });
    workerRuntime?.providerEvents.bindCommandPreparation((execution, batch) => this.prepareWorkerEvent(execution, batch));
    workerRuntime?.providerEvents.bindCommitted((execution, result) => this.applyWorkerReceipt(execution, result));
    workerRuntime?.bindRecovered((execution, outcome) => this.handleWorkerRecovery(execution, outcome));
    workerRuntime?.bindUnsavedEndingSettled((execution) => this.settleRecoveredEvidence(execution));
    workerRuntime?.bindUnsavedAgentStop((execution) => this.stopUnsavedAgent(execution));
    this.eventPublication.registerPipelineStart(() => this.initializeProviderEvents());
  }

  /** A turn whose finish was refused has already left the worker, so its provider is resolved through the registry. */
  private async stopUnsavedAgent(execution: ExecutionIdentity): Promise<void> {
    const { threadId } = execution;
    const runtime = this.turnRuntime.snapshot(threadId);
    if (runtime?.turnExecutionId !== execution.executionId) return;
    const providerId = this.activeProviderId(threadId);
    const provider = this.lifecycles.workerFor(execution)?.provider
      ?? (providerId ? this.nativeProviders.resolve(providerId) : undefined);
    if (!provider) return;
    await this.stopWorkerProvider({ threadId, sessionId: `mcode-${threadId}`, ...(providerId ? { providerId } : {}), runtime },
      provider);
  }

  /** Retain a turn's release promises while test ingress drains, even after its lifecycle ends. */
  workerTurnForTest(threadId: string): Readonly<Pick<WorkerOwnedTurn, "terminalRelease" | "ending">> | undefined {
    return this.lifecycles.worker(threadId);
  }

  /** The running worker turn a steer may join. A stopping or finishing turn takes no new messages. */
  private steerableTurn(threadId: string): SteerableTurn | null {
    const owned = this.lifecycles.worker(threadId);
    if (!owned || !this.acceptsNewInput(threadId, owned)) return null;
    const provider = owned.provider;
    const steerTurn = provider.steerTurn?.bind(provider);
    const turn = { sessionId: owned.prepared.request.sessionId, threadId, turnExecutionId: owned.execution.executionId };
    return {
      turnExecutionId: turn.turnExecutionId,
      workspaceId: owned.prepared.request.workspaceId,
      providerId: provider.id,
      holdsDelegationLease: owned.prepared.threadControl !== null,
      steer: steerTurn && provider.descriptor.capabilities.some((capability) => capability.name === "turn-steer"
        && capability.support === "supported") ? (input) => steerTurn({ ...turn, ...input }).pipe(
        Effect.mapError((error: { readonly cause: unknown }) => error.cause),
      ) : null,
    };
  }

  private acceptsNewInput(threadId: string, owned: WorkerOwnedTurn): boolean {
    const snapshot = this.turnRuntime.snapshot(threadId);
    if (snapshot?.phase !== "running" || snapshot.turnExecutionId !== owned.execution.executionId) return false;
    if (owned.terminalCommitted || owned.stopRequested || owned.stopInProgress) return false;
    return this.mutationReservations.get(threadId)?.state !== "stopping";
  }

  /** Return the server tracker generation that owns live file effects for a thread. */
  private getCurrentFileEffectTurnId(threadId: string): string | undefined {
    return this.turnFileTracker.getCurrentTurnId(threadId);
  }

  /**
   * The provider running the thread's current turn. A switching send keeps the persisted provider until the
   * target accepts the turn, so stop and teardown must follow the dispatch, not the thread row.
   */
  private activeProviderId(threadId: string): ProviderId | undefined {
    return this.turnDispatchByThread.get(threadId)?.effectiveProvider
      ?? this.runtimePersistence.load(threadId)?.provider as ProviderId | undefined;
  }

  /** Mark an admitted provider turn active for memory-pressure accounting. */
  markProviderTurnActive(threadId: string): void {
    if (this.activeSessionIds.has(threadId)) return;
    this.activeSessionIds.add(threadId);
    this.memoryPressureService.markActive(threadId);
  }

  /** Return the authoritative runtime state for one thread. */
  snapshot(threadId: string): TurnRuntimeSnapshot | undefined {
    return this.turnRuntime.snapshot(threadId);
  }

  /** Observe release even when admission failed before any terminal event existed. */
  onRuntimeReleased(listener: (threadId: string) => void): () => void {
    this.runtimeReleaseListeners.add(listener);
    return () => { this.runtimeReleaseListeners.delete(listener); };
  }

  /** The cause of a provider-reported interruption: Mcode's own shutdown stops providers, which report it as their own. */
  providerInterruptionEnding(): TurnEndingCause {
    return { cause: this.shuttingDown ? "app_closed" : "provider_exited" };
  }

  /** Stop the active provider when its event state cannot become durable. */
  stopForEventApplicationFailure(event: AgentEvent, reason: string): void {
    const executionId = event.turnExecutionId;
    if (!executionId || !isActiveRuntimeExecution(this.turnRuntime.snapshot(event.threadId) ?? null, executionId)) return;
    logger.error(reason, { threadId: event.threadId, turnExecutionId: executionId, eventType: event.type });
    let providerId: ProviderId | undefined;
    try {
      providerId = this.activeProviderId(event.threadId);
    } catch (error) {
      logger.warn("Provider lookup failed after event application failure", {
        threadId: event.threadId,
        turnExecutionId: executionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (providerId) {
      try {
        void this.resources.run(this.effectRunner, this.nativeProviders.resolve(providerId).stopSession(`mcode-${event.threadId}`).pipe(Effect.mapError((error: { readonly cause: unknown }) => error.cause))).catch((error: unknown) => {
          logger.warn("Provider stop failed after event application failure", {
            threadId: event.threadId,
            turnExecutionId: executionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      } catch (error) {
        logger.warn("Provider resolution failed after event application failure", {
          threadId: event.threadId,
          turnExecutionId: executionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    this.clearTurnDispatch(event.threadId);
  }

  /** Stop a provider stream that the runtime cannot admit. */
  private stopUnadmittedTurn(threadId: string, providerId: ProviderId | undefined, reason: string): void {
    logger.warn("Ignoring TurnStarted that the runtime did not admit", { threadId, providerId, reason });
    if (!providerId) return;
    try {
      void this.resources.run(this.effectRunner, this.nativeProviders.resolve(providerId).stopSession(`mcode-${threadId}`).pipe(Effect.mapError((error: { readonly cause: unknown }) => error.cause))).catch((error: unknown) => {
        logger.warn("Failed to stop unadmitted provider turn", {
          threadId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    } catch (error) {
      logger.warn("Failed to resolve provider for unadmitted turn", {
        threadId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private runtimeAdmissionAuthority(): TurnRuntimeAdmissionAuthority {
    return {
      reserve: (command) => this.startupFixGuard
        ? this.startupFixGuard(command.threadId, () => this.reserveTurnAdmission(command))
        : this.reserveTurnAdmission(command),
      activate: (lease) => this.activateTurnAdmission(lease),
      abort: (lease) => this.abortTurnAdmission(lease),
      release: (lease) => this.releaseTurnAdmission(lease),
      owns: (lease) => this.ownsTurnAdmission(lease),
    };
  }

  /** Reserve one runtime generation and its mutation lease for a new admitted turn. */
  private reserveTurnAdmission(command: SendMessageCommand): TurnRuntimeLease {
    // Shutdown's last capture of running turns may already be taken, and a turn admitted after it would be lost.
    if (this.admissionClosed) throw new TurnAdmissionError("unavailable", "Mcode is shutting down");
    if (!this.reserveTurn(command.threadId)) {
      throw new TurnAdmissionError("busy", `Thread ${command.threadId} already has an active agent session`);
    }
    const token = this.reserveMutationToken(command);
    if (!token) {
      this.activeSessionIds.delete(command.threadId);
      throw new TurnAdmissionError("pending_mutation", `Thread ${command.threadId} already has a pending mutation`);
    }
    const generation = (this.turnGenerations.get(command.threadId) ?? 0) + 1;
    this.turnGenerations.set(command.threadId, generation);
    const turnExecutionId = this.turnRuntime.start(command.threadId).turnExecutionId!;
    this.lifecycles.admit(command.threadId, turnExecutionId);
    this.activeMutationReservations.set(command.threadId, token);
    if (command.onRuntimeReleased) this.runtimeReleaseCallbacks.set(turnExecutionId, command.onRuntimeReleased);
    command.onTurnStarted?.({ threadId: command.threadId, turnExecutionId, phase: "running" });
    return { threadId: command.threadId, turnExecutionId, mutationReservationToken: token, generation };
  }

  /** Reuse an approved mutation lease or reserve one for a normal composer turn. */
  private reserveMutationToken(command: SendMessageCommand): string | null {
    if (!command.mutationReservationToken) {
      return this.mutationReservations.reserve(command.threadId, "activeTurn");
    }
    return this.mutationReservations.owns(command.threadId, command.mutationReservationToken, "activeTurn")
      ? command.mutationReservationToken
      : null;
  }

  /** Mark a leased runtime active only after admission has validated its durable setup. */
  private activateTurnAdmission(lease: TurnRuntimeLease): void {
    if (!this.ownsTurnAdmission(lease)) {
      throw new Error(`Turn admission lost runtime ownership: ${lease.threadId}`);
    }
    this.memoryPressureService.markActive(lease.threadId);
  }

  /** Release a failed admission without disturbing a replacement turn that won the lease. */
  private releaseTurnAdmission(lease: TurnRuntimeLease): void {
    const wasStopped = this.lifecycles.releaseAdmission(lease) !== undefined;
    const ownsRuntime = this.turnRuntime.snapshot(lease.threadId)?.turnExecutionId === lease.turnExecutionId;
    const ownsMutation = this.activeMutationReservations.get(lease.threadId) === lease.mutationReservationToken;
    if ((ownsRuntime || ownsMutation) && this.activeSessionIds.delete(lease.threadId)) {
      this.memoryPressureService.markIdle(lease.threadId);
    }
    if (ownsMutation) this.activeMutationReservations.delete(lease.threadId);
    this.mutationReservations.release(lease.threadId, lease.mutationReservationToken);
    // A failed admission never reaches `trackSessionEnded`, so waiters on the release (a switch's event
    // subscription, a queued turn's completion) would otherwise never be told.
    const released = this.runtimeReleaseCallbacks.get(lease.turnExecutionId);
    this.runtimeReleaseCallbacks.delete(lease.turnExecutionId);
    released?.(wasStopped ? undefined : "admission-failed");
    for (const listener of this.runtimeReleaseListeners) listener(lease.threadId);
  }

  /** Terminalize an admitted turn when durable admission cannot complete. */
  private async abortTurnAdmission(lease: TurnRuntimeLease): Promise<void> {
    const finishedDurably = await this.finishUnsentWorkerTurn(lease.threadId, lease.turnExecutionId);
    const terminalizedRuntime = this.turnRuntime.terminalize(lease.threadId, lease.turnExecutionId, "errored");
    if (!finishedDurably && !terminalizedRuntime) return;
    this.clearTurnDispatch(lease.threadId);
    this.trackSessionEnded(lease.threadId, lease.turnExecutionId);
  }

  /** Check exact runtime generation and reservation ownership before provider work. */
  private ownsTurnAdmission(lease: TurnRuntimeLease): boolean {
    return this.ownsActiveTurnExecution(
      lease.threadId,
      lease.turnExecutionId,
      lease.mutationReservationToken,
    );
  }

  /** Set up generic turn tracking, apply a stable command receipt, then send through the provider. */
  private async dispatchPreparedTurn(prepared: PreparedTurnDispatch): Promise<void> {
    if (!this.ownsTurnAdmission(prepared.lease)) {
      const stop = this.lifecycles.stopBeforeSend(prepared.lease);
      const terminal: UnsentWorkerTerminal = stop
        ? { outcome: "cancelled", stop }
        : { outcome: "errored" };
      await this.finishUnsentWorkerTurn(prepared.lease.threadId, prepared.lease.turnExecutionId, terminal);
      this.releaseTurnAdmission(prepared.lease);
      return;
    }
    try {
      await this.prepareRuntimeDispatch(prepared);
      await this.activatePreparedCommandEffect(prepared);
      await this.startPreparedProviderDispatch(prepared);
    } catch (error) {
      logger.error("Prepared turn dispatch failed", { threadId: prepared.lease.threadId,
        error: error instanceof Error ? error.message : String(error) });
      await this.failPreparedTurnDispatch(prepared, error);
    }
  }

  /** Bind file evidence and the exact provider route after the parent start receipt. */
  private async prepareRuntimeDispatch(prepared: PreparedTurnDispatch): Promise<void> {
    const worker = this.requireWorkerRuntime();
    const files = this.requireWorkerFiles();
    const snapshots = this.snapshots;
    if (!snapshots) throw new Error("Worker-owned turn requires snapshot service");
    const execution = this.executionFor(prepared);
    const provider = this.nativeProviders.resolve(prepared.provider.id);
    let baselineRef: string | null = null;
    try {
      baselineRef = this.pins
        ? (await this.pins.captureBaseline(prepared.cwd, execution.threadId, execution.executionId)).tree
        : await snapshots.captureRef(prepared.cwd);
    } catch (error) {
      logger.warn("Could not capture initial turn snapshot", {
        threadId: execution.threadId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (!this.ownsTurnAdmission(prepared.lease)) throw new Error("Worker turn lost admission during file preparation");
    await this.fileEvidence?.begin(execution);
    const handoff = files.begin({ ...execution, deliveryAttempt: 1, cwd: prepared.cwd, baselineRef });
    const began = await worker.owner.submit(execution, {
      kind: "begin-files", cwd: prepared.cwd, handoff, deliveryAttempt: 1,
    });
    if (began.kind !== "committed" && began.kind !== "accepted") throw new Error("Worker file handoff was not committed");
    this.markProviderTurnActive(execution.threadId);
    await worker.providerEvents.bind(execution, 1);
    this.lifecycles.bind(execution, {
      execution, prepared, provider, deliveryAttempt: 1,
      terminalCommitted: false, persistedPublished: false, releaseStarted: false,
    });
    if (provider.id === "codex") {
      const codex = this.codexProvider(provider);
      codex.setCanonicalTurnDeliveryFailureHandler((routing, error) => this.handleWorkerDeliveryFailure(routing, error));
    }
    await this.turnAdmissions.markDispatchActive(execution.threadId);
  }

  private executionFor(prepared: PreparedTurnDispatch): ExecutionIdentity {
    return {
      threadId: prepared.lease.threadId,
      turnId: prepared.request.turnId,
      executionId: prepared.lease.turnExecutionId,
    };
  }

  private codexProvider(provider: WorkerOwnedTurn["provider"]) {
    if (provider.id !== "codex" || !("retireCanonicalTurnEvents" in provider)
      || !("fenceCanonicalTurnEvents" in provider)) {
      throw new Error("Codex provider has no worker-owned event route");
    }
    return provider;
  }

  private requireWorkerRuntime(): WorkerOwnedTurnRuntime {
    if (!this.workerRuntime) throw new Error("Worker-owned turn runtime is unavailable");
    return this.workerRuntime;
  }

  private fenceWorkerProvider(provider: WorkerOwnedTurn["provider"], execution: ExecutionIdentity, deliveryAttempt: number,
    discardQueued = false): Effect.Effect<void, unknown> {
    return provider.id === "codex"
      ? this.codexProvider(provider).fenceCanonicalTurnEvents({ ...execution, deliveryAttempt }, { discardQueued }).pipe(Effect.mapError((error) => error.cause))
      : Effect.tryPromise({ try: () => this.requireWorkerRuntime().providerEvents.fence(execution), catch: (error) => error });
  }

  private retireWorkerProvider(provider: WorkerOwnedTurn["provider"], execution: ExecutionIdentity, deliveryAttempt: number): Effect.Effect<void, unknown> {
    return provider.id === "codex"
      ? this.codexProvider(provider).retireCanonicalTurnEvents({ ...execution, deliveryAttempt }).pipe(Effect.mapError((error) => error.cause)) : Effect.void;
  }

  private requireWorkerFiles(): ExecutionFileEvidenceCoordinator {
    if (!this.workerFiles) throw new Error("Worker-owned file capture is unavailable");
    return this.workerFiles;
  }

  /** Attach host-captured evidence before the exact provider batch enters its mailbox. */
  private async prepareWorkerEvent(
    execution: ExecutionIdentity,
    batch: WorkerOwnedProviderEventBatch,
  ): Promise<Extract<ExecutionWorkCommand, { kind: "event" }>> {
    const active = this.requireActiveWorkerTurn(execution, batch.deliveryAttempt);
    const event = this.parentRuntimeEvent(batch);
    const fileObservation = event?.type === "toolUse"
      ? this.takeOptionalFileObservation(event, batch.deliveryAttempt) : null;
    observeWorkerRetries(active, event);
    const terminal = event ? this.prepareTerminalWorkerEvent(active, event) : null;
    return {
      kind: "event", phase: batch.phase, nativeCursor: batch.nativeCursor ?? null,
      events: batch.events, deliveryAttempt: batch.deliveryAttempt,
      ...(fileObservation ? { capturedFileObservation: fileObservation } : {}),
      ...(terminal ? { terminalInput: terminal.input } : {}),
      ...(terminal?.files ? { frozenFileEvidence: terminal.files } : {}),
    };
  }

  private takeOptionalFileObservation(event: Extract<AgentEvent, { type: "toolUse" }>, attempt: number) {
    try {
      return this.requireWorkerFiles().take(event, attempt);
    } catch (error) {
      logger.warn("Provider file capture unavailable", { threadId: event.threadId, executionId: event.turnExecutionId,
        deliveryAttempt: attempt, errorType: error instanceof Error ? error.name : "unknown" });
      return null;
    }
  }

  private requireActiveWorkerTurn(execution: ExecutionIdentity, attempt: number): WorkerOwnedTurn {
    const active = this.lifecycles.workerFor(execution);
    if (!active || active.deliveryAttempt !== attempt) {
      throw new Error("Provider event has no matching worker-owned turn");
    }
    return active;
  }

  private parentRuntimeEvent(batch: WorkerOwnedProviderEventBatch): AgentEvent | null {
    if (batch.events.length !== 1) return null;
    const draft = batch.events[0];
    if (!draft || draft.payload.type !== "item.recorded") return null;
    const payload = draft.payload.item.payload;
    if (payload.projection !== "providerRuntimeEvent") return null;
    const parsed = ProviderRuntimeEventSchema().safeParse(payload.runtimeEvent);
    if (!parsed.success) throw new Error("Worker event has an invalid provider runtime payload");
    if (writerOwnedProviderExtension(parsed.data.extension)) return null;
    const event = parsed.data.event;
    if (!matchesWorkerEvent(event, batch)) {
      throw new Error("Worker event belongs to a different execution");
    }
    return event;
  }

  private prepareTerminalWorkerEvent(active: WorkerOwnedTurn, event: AgentEvent) {
    const outcome = workerTerminalOutcome(event);
    return outcome ? this.prepareWorkerTerminal(active, outcome, event) : null;
  }

  private prepareWorkerTerminal(active: WorkerOwnedTurn, outcome: TurnOutcome, event: AgentEvent): {
    input: DataOnlyParentTurnFinishInput;
    files: ReturnType<ExecutionFileEvidenceCoordinator["seal"]>;
  } {
    const ending = workerProviderEnding(active, outcome, event, this.providerInterruptionEnding());
    const files = this.sealOptionalFileEvidence(active, outcome);
    if (!files) logger.warn("Provider terminal file evidence unavailable", { threadId: active.execution.threadId,
      executionId: active.execution.executionId, deliveryAttempt: active.deliveryAttempt });
    return {
      files,
      input: {
        ...active.execution,
        providerId: active.prepared.providerId,
        providerIdentities: active.prepared.parentStartInput.providerIdentities,
        outcome,
        deliveryAttempt: active.deliveryAttempt,
        projection: { kind: "writer-staged" },
        ...(ending ? { ending } : {}),
      },
    };
  }

  private sealOptionalFileEvidence(active: WorkerOwnedTurn, outcome: TurnOutcome): ReturnType<ExecutionFileEvidenceCoordinator["seal"]> {
    try {
      const frozen = this.requireWorkerFiles().seal({ ...active.execution, deliveryAttempt: active.deliveryAttempt, outcome });
      if (frozen) this.fileEvidence?.expect(active.execution, frozen);
      return frozen;
    } catch (error) {
      logger.warn("Provider terminal file capture failed", { threadId: active.execution.threadId,
        executionId: active.execution.executionId, errorType: error instanceof Error ? error.name : "unknown" });
      return null;
    }
  }

  /** Update volatile runtime state only after the semantic writer has acknowledged the event. */
  private async applyWorkerReceipt(
    execution: ExecutionIdentity,
    result: Extract<ExecutionWorkerResult, { kind: "committed" | "accepted" }>,
  ): Promise<void> {
    const active = this.lifecycles.workerFor(execution);
    if (!active) return;
    const event = result.parentEvent?.publication.event;
    if (!event) return;
    this.applyWorkerTerminalReceipt(active, event);
    try {
      this.applyWorkerFeatureReceipt(active, result);
      this.publishWorkerPersistence(active, result);
    } catch (error) {
      logger.warn("Accepted provider event side effect failed", { threadId: execution.threadId,
        executionId: execution.executionId, eventType: event.type, errorType: error instanceof Error ? error.name : "unknown" });
    }
    if (event.type === "ended") {
      // The callback still belongs to the route's pending set. Release on the next task.
      active.terminalRelease = this.resources.run(this.effectRunner, Effect.gen({ self: this }, function* () {
        yield* this.resources.sleep(0);
        if (active.ending) return yield* Effect.tryPromise({ try: () => active.ending!, catch: (error) => error });
        if (isLostProviderStream(event) && result.kind === "accepted" && !active.terminalCommitted) {
          return yield* Effect.tryPromise({ try: () => Promise.resolve(this.finishLostWorkerStream(active)), catch: (error) => error });
        }
        yield* Effect.tryPromise({ try: () => this.releaseWorkerTurn(active), catch: (error) => error });
      }));
      active.terminalRelease.catch((error: unknown) => {
        logger.error("Worker-owned terminal release failed", { threadId: execution.threadId,
          error: error instanceof Error ? error.message : String(error) });
      });
    }
  }

  private applyWorkerFeatureReceipt(
    active: WorkerOwnedTurn,
    result: Extract<ExecutionWorkerResult, { kind: "committed" | "accepted" }>,
  ): void {
    this.reportWorkerPlanOutcome(active.execution.threadId, result);
    const event = result.parentEvent?.publication.event;
    if (event?.type === "message" && active.prepared.providerId === "codex") {
      this.featureEffects.onAssistantMessage("codex", event);
    }
    for (const intent of result.parentEvent?.runtime ?? []) {
      if (intent.kind === "plan-captured") this.featureEffects.onPlanPersisted(active.execution.threadId);
      if (intent.kind === "assistant-message-feature") {
        this.featureEffects.onAssistantMessage(active.prepared.providerId, intent.event);
      }
    }
  }

  private reportWorkerPlanOutcome(
    threadId: string,
    result: Extract<ExecutionWorkerResult, { kind: "committed" | "accepted" }>,
  ): void {
    for (const intent of result.parentEvent?.runtime ?? []) {
      if (intent.kind === "plan-capture-outcome" && intent.outcome === "missing") {
        logger.warn("Planning turn produced no plan", { threadId, outcome: intent.outcome });
      }
    }
  }

  private applyWorkerTerminalReceipt(active: WorkerOwnedTurn, event: AgentEvent): void {
    if (event.type === "turnStarted") this.markProviderTurnActive(event.threadId);
    const outcome = workerTerminalOutcome(event);
    if (!outcome) return;
    this.collectWorkerFileEvidence(active);
    active.terminalCommitted = true;
    active.terminalOutcome = outcome;
    this.turnRuntime.terminalize(active.execution.threadId, active.execution.executionId, outcome);
  }

  private publishWorkerPersistence(
    active: WorkerOwnedTurn | undefined,
    result: Extract<ExecutionWorkerResult, { kind: "committed" | "accepted" }>,
  ): void {
    if (!active) return;
    const persisted = result.kind === "committed" ? result.terminalPersistence : undefined;
    if (!persisted || active.persistedPublished) return;
    active.persistedPublished = true;
    publishTurnPersisted(active.execution, persisted);
  }

  private async releaseWorkerTurn(active: WorkerOwnedTurn): Promise<void> {
    if (active.releasing) return active.releasing;
    if (active.releaseStarted || active.stopInProgress || !active.terminalCommitted) return;
    active.releasing = this.performWorkerRelease(active);
    try { await active.releasing; } catch (error) { active.releasing = undefined; throw error; }
  }

  private performWorkerRelease(active: WorkerOwnedTurn): Promise<void> {
    return this.resources.run(this.effectRunner, Effect.gen({ self: this }, function* () {
      active.releaseStarted = true;
      const { execution, provider, deliveryAttempt } = active;
      const release = yield* Effect.result(Effect.gen({ self: this }, function* () {
        yield* Effect.tryPromise({ try: () => Promise.resolve(this.fileEvidence?.collected(execution)), catch: (error) => error });
        if (active.deliveryFailed) {
          yield* this.fenceWorkerProvider(provider, execution, deliveryAttempt).pipe(Effect.ignore);
          yield* this.retireWorkerProvider(provider, execution, deliveryAttempt).pipe(Effect.ignore);
        } else {
          yield* this.fenceWorkerProvider(provider, execution, deliveryAttempt);
          yield* this.retireWorkerProvider(provider, execution, deliveryAttempt);
        }
        yield* Effect.tryPromise({ try: () => this.requireWorkerRuntime().providerEvents.retire(execution), catch: (error) => error });
        // A saving exit that released the worker first ends the turn through `handleWorkerRecovery`.
        if (!(yield* Effect.tryPromise({ try: () => this.requireWorkerRuntime().owner.release(execution), catch: (error) => error }))) return;
        this.requireWorkerFiles().retire(execution.threadId, execution.executionId, deliveryAttempt);
        this.lifecycles.end(execution, active);
        this.trackSessionEnded(execution.threadId, execution.executionId);
        if (active.terminalOutcome === "completed") this.featureEffects.refreshAfterTurn(execution.threadId);
        this.clearTurnDispatch(execution.threadId);
        this.clearTurnEndedState(execution.threadId);
        void this.resolveAbandonedEvidence(execution.threadId);
        this.settlePinsInBackground(execution);
      }));
      if (Result.isFailure(release)) {
        active.releaseStarted = false;
        yield* Effect.tryPromise({ try: () => this.requireWorkerRuntime().recoverRejected(execution), catch: (error) => error });
        return yield* Effect.fail(release.failure);
      }
    }).pipe(Effect.onInterrupt(() => Effect.sync(() => { active.releaseStarted = false; }))));
  }

  private finishLostWorkerStream(active: WorkerOwnedTurn): Promise<void> | undefined {
    if (active.ending) return active.ending;
    const { execution } = active;
    if (this.lifecycles.workerFor(execution) !== active || active.releaseStarted
      || active.stopInProgress || active.terminalCommitted) return;
    return this.endWorkerTurn(active, () => this.completeLostWorkerStream(active));
  }

  /**
   * Start a non-stop ending, or join the one already under way so only the first decides the outcome.
   * The promise settles only once an outcome is saved, by `finish` or by recovery when `finish` fails.
   */
  private endWorkerTurn(active: WorkerOwnedTurn, finish: () => Promise<void>): Promise<void> {
    // Deferred so `ending` is set before `finish` runs; a Stop arriving in between must already see it.
    active.ending ??= Promise.resolve().then(finish)
      .catch((failure: unknown) => this.recoverFailedEnding(active, failure));
    return active.ending;
  }

  /**
   * Recovery saves Interrupted (or keeps a terminal already saved) and releases the turn, so the ending
   * is complete and Stop must not report the ending's own failure. Only a failed recovery rejects; it
   * clears `ending` so the next Stop makes its own attempt instead of joining a dead promise.
   */
  private async recoverFailedEnding(active: WorkerOwnedTurn, failure: unknown): Promise<void> {
    const { execution } = active;
    logger.error("Worker turn ending failed; recovering the turn", { threadId: execution.threadId,
      executionId: execution.executionId, error: failure instanceof Error ? failure.message : String(failure) });
    try {
      await this.requireWorkerRuntime().recoverRejected(execution);
    } catch (recoveryFailure) {
      active.ending = undefined;
      throw recoveryFailure;
    }
  }

  private async completeLostWorkerStream(active: WorkerOwnedTurn): Promise<void> {
    const { execution, provider, deliveryAttempt } = active;
    this.requireWorkerFiles().fence(execution.threadId, execution.executionId, deliveryAttempt);
    await this.resources.run(this.effectRunner, this.fenceWorkerProvider(provider, execution, deliveryAttempt));
    if (active.terminalCommitted) return this.releaseWorkerTurn(active);
    const frozen = this.requireWorkerFiles().seal({ ...execution, deliveryAttempt, outcome: "interrupted" });
    await this.finishWorkerTurn(active, frozen, { outcome: "interrupted", ending: this.providerInterruptionEnding() });
  }

  /** Git work must not hold the thread after release; pin failures are logged, never thrown. */
  private settlePinsInBackground(execution: ExecutionIdentity): void {
    const pins = this.pins;
    pins?.runInBackground(() => pins.settleExecution(execution.threadId, execution.executionId));
  }

  private async resolveAbandonedEvidence(threadId: string): Promise<void> {
    // Startup resolves every row still tracking, so a failed sweep must not block release or admission.
    await this.fileEvidence?.resolveAbandoned(threadId).catch((error: unknown) =>
      logger.warn("Abandoned file evidence sweep failed", { threadId, error: String(error) }));
  }

  /** A recovered ending is saved without the publication that normally marks the turn's file evidence saved. */
  private settleRecoveredEvidence(execution: ExecutionIdentity): void {
    this.fileEvidence?.tracked(execution, "lost");
    this.fileEvidence?.terminalSaved(execution);
  }

  private handleWorkerRecovery(execution: ExecutionIdentity, outcome: UnsavedTurnOutcome = "interrupted"): void {
    this.settleRecoveredEvidence(execution);
    void this.resolveAbandonedEvidence(execution.threadId);
    // Recovery has committed the interruption, so the baseline pin can settle.
    this.settlePinsInBackground(execution);
    if (this.turnRuntime.snapshot(execution.threadId)?.turnExecutionId !== execution.executionId) return;
    const active = this.lifecycles.workerFor(execution);
    if (this.lifecycles.worker(execution.threadId) !== active) return;
    this.lifecycles.end(execution);
    if (active) this.recoverWorkerProvider(active);
    this.turnRuntime.terminalize(execution.threadId, execution.executionId, outcome);
    this.trackSessionEnded(execution.threadId, execution.executionId);
    this.clearTurnDispatch(execution.threadId);
    this.clearTurnEndedState(execution.threadId);
  }

  private recoverWorkerProvider(active: WorkerOwnedTurn): void {
    const { execution } = active;
    void this.resources.run(this.effectRunner, this.fenceWorkerProvider(active.provider, execution, active.deliveryAttempt)).catch((error: unknown) => {
      logger.warn("Recovered worker provider fence failed", { threadId: execution.threadId,
        error: error instanceof Error ? error.message : String(error) });
    });
    void this.requireWorkerRuntime().providerEvents.retire(execution).catch((error: unknown) => {
      logger.warn("Recovered worker provider route cleanup failed", { threadId: execution.threadId,
        error: error instanceof Error ? error.message : String(error) });
    });
    this.requireWorkerFiles().retire(execution.threadId, execution.executionId, active.deliveryAttempt);
    void this.resources.run(this.effectRunner, active.provider.stopSession(active.prepared.request.sessionId).pipe(Effect.mapError((error: { readonly cause: unknown }) => error.cause))).catch((error: unknown) => {
      logger.warn("Recovered worker provider stop failed", { threadId: execution.threadId,
        error: error instanceof Error ? error.message : String(error) });
    });
  }

  /** Activate command-specific state only after the runtime can still dispatch. */
  private async activatePreparedCommandEffect(prepared: PreparedTurnDispatch): Promise<void> {
    if (!this.ownsTurnAdmission(prepared.lease)) {
      this.releaseTurnAdmission(prepared.lease);
      return;
    }
    await this.turnAdmissions.activateCommandEffect(prepared.commandEffect);
    if (!this.ownsTurnAdmission(prepared.lease)) {
      await this.turnAdmissions.rollbackCommandEffect(prepared.commandEffect);
      this.releaseTurnAdmission(prepared.lease);
    }
  }

  private async startPreparedProviderDispatch(prepared: PreparedTurnDispatch): Promise<void> {
    if (!this.ownsTurnAdmission(prepared.lease)) return;
    this.applyThreadControlLease(prepared.threadControl);
    const dispatch = this.createTurnDispatch(prepared);
    this.turnDispatchByThread.set(prepared.lease.threadId, dispatch);
    this.bindClaudeCanonicalDelivery(prepared.provider);
    if (prepared.dispatchRefusal) return this.handleInitialDispatchFailure(prepared.lease.threadId, dispatch, prepared.dispatchRefusal);
    if (prepared.replaceSession) await this.replacePooledSession(prepared);
    await this.sendPreparedDispatch(prepared.lease.threadId, dispatch);
  }

  /** Evict the pooled session while suppressing its teardown `Ended`, which would otherwise end the new turn. */
  private async replacePooledSession(prepared: PreparedTurnDispatch): Promise<void> {
    await this.lifecycles.withPooledEviction(this.executionFor(prepared),
      () => this.evictPooledSession(this.nativeProviders.resolve(prepared.providerId), prepared.request.sessionId));
  }

  private bindClaudeCanonicalDelivery(provider: Pick<NativeAgentProvider, "id">): void {
    if (!hasClaudeCanonicalDelivery(provider)) return;
    provider.setCanonicalTurnDeliveryFailureHandler((routing, error) => this.handleClaudeDeliveryFailure(routing, error));
  }

  private async handleClaudeDeliveryFailure(routing: ClaudeCanonicalEventRouting, error: Error): Promise<void> {
    const dispatch = this.turnDispatchByThread.get(routing.threadId);
    if (!dispatch || dispatch.effectiveProvider !== "claude"
      || dispatch.turnRequest.turnId !== routing.turnId
      || dispatch.turnRequest.turnExecutionId !== routing.executionId
      || (dispatch.turnRequest.deliveryAttempt ?? 1) !== routing.deliveryAttempt) return;
    const identity = this.turnDispatchIdentity(dispatch);
    if (!this.getCurrentTurnDispatch(routing.threadId, identity)) return;
    if (this.lifecycles.worker(routing.threadId)) return this.handleWorkerDeliveryFailure(routing, error);

  }

  private createTurnDispatch(prepared: PreparedTurnDispatch) {
    return {
      sendTurnInFlight: false,
      dispatchStarted: false,
      sessionName: prepared.request.sessionId,
      resolvedProvider: prepared.provider,
      effectiveProvider: prepared.providerId,
      threadControl: prepared.threadControl,
      turnRequest: prepared.request,
      commandEffect: prepared.commandEffect,
      mutationReservationToken: prepared.lease.mutationReservationToken,
      generation: prepared.lease.generation,
    };
  }

  /** Apply the provider-neutral thread-control directive selected during admission. */
  private applyThreadControlLease(directive: ThreadControlLeaseDirective | null): void {
    if (directive) this.threadControlMcp?.activate(directive);
  }

  private async sendPreparedDispatch(
    threadId: string,
    dispatch: ReturnType<TurnRuntimeController["createTurnDispatch"]>,
  ): Promise<void> {
    dispatch.sendTurnInFlight = true;
    try {
      await this.sendProviderTurn(threadId, dispatch);
      dispatch.sendTurnInFlight = false;
      logger.info("Message sent via provider", {
        threadId,
        session: dispatch.sessionName,
        model: dispatch.turnRequest.model,
      });
    } catch (error) {
      dispatch.sendTurnInFlight = false;
      await this.handleInitialDispatchFailure(threadId, dispatch, error);
    }
  }

  /** Invoke a provider only while its AgentService mutation lease remains current. */
  private sendProviderTurn(
    threadId: string,
    dispatch: ReturnType<TurnRuntimeController["createTurnDispatch"]>,
  ): Promise<void> {
    return this.resources.run(this.effectRunner, Effect.gen({ self: this }, function* () {
      if (typeof dispatch.turnRequest.turnExecutionId !== "string") {
        throw new Error("Turn execution identity required at provider dispatch boundary");
      }
      const send = this.mutationReservations.runIfOwned(
        threadId,
        dispatch.mutationReservationToken,
        "activeTurn",
        () => {
          dispatch.dispatchStarted = true;
          const provider: Pick<NativeAgentProvider<{ readonly _tag: string; readonly cause: unknown }>, "id" | "sendTurn"> = this.nativeProviders.resolve(dispatch.effectiveProvider);
          const request = dispatch.turnRequest;
          // Preserve the Claude bridge's provider-option projection until the facade is removed.
          return provider.sendTurn(provider.id === "claude" ? { ...request, providerOptions: {
            thinking: "thinking" in request.providerOptions ? request.providerOptions.thinking : undefined,
            fastMode: "fastMode" in request.providerOptions ? request.providerOptions.fastMode : undefined,
          } } : request);
        },
      );
      if (send !== undefined) yield* send.pipe(Effect.mapError((error: { readonly cause: unknown }) => error.cause));
    }));
  }

  private async handleInitialDispatchFailure(
    threadId: string,
    dispatch: ReturnType<TurnRuntimeController["createTurnDispatch"]>,
    error: unknown,
  ): Promise<void> {
    if (!this.mutationReservations.owns(threadId, dispatch.mutationReservationToken, "activeTurn")) return;
    const workerTurn = this.lifecycles.worker(threadId);
    if (!workerTurn) return;
    // The saved outcome carries this reason only if its own write succeeds, so log it for recovery.
    logger.warn("Worker provider start failed", { threadId, executionId: workerTurn.execution.executionId,
      error: error instanceof Error ? error.message : String(error) });
    let ownEndingFinished = false;
    await this.endWorkerTurn(workerTurn, async () => {
      await this.failWorkerDispatch(workerTurn, error);
      ownEndingFinished = true;
    });
    // This send's own ending either saved the start failure or found the provider's terminal already
    // saved and released the turn; either way a saved outcome speaks for this send. When recovery or an
    // earlier ending decided the outcome instead, nothing saved carries the start failure, so the send
    // reports it, or the user never learns why the turn did not start.
    if (!ownEndingFinished) throw error;
  }

  private async failWorkerDispatch(active: WorkerOwnedTurn, error: unknown): Promise<void> {
    const { execution, deliveryAttempt, provider } = active;
    this.requireWorkerFiles().fence(execution.threadId, execution.executionId, deliveryAttempt);
    if (active.deliveryFailed) {
      await this.resources.run(this.effectRunner, this.fenceWorkerProvider(provider, execution, deliveryAttempt).pipe(Effect.ignore));
    } else {
      await this.resources.run(this.effectRunner, this.fenceWorkerProvider(provider, execution, deliveryAttempt));
    }
    if (active.terminalCommitted) return this.releaseWorkerTurn(active);
    const message = error instanceof Error ? error.message : String(error);
    const { outcome, ending } = providerFailureTerminal(persistTurnFailure({ failure: dispatchFailure(error),
      provider: active.prepared.providerId, message, acceptedAt: Date.now(),
      ...(active.lastRetries ? { lastRetries: active.lastRetries } : {}) }));
    const frozen = this.sealOptionalFileEvidence(active, outcome);
    if (!frozen) this.fileEvidence?.expectUnsent(execution, true);
    const result = await this.requireWorkerRuntime().owner.submit(execution, {
      kind: "finish-from-state", outcome, ...(frozen ? { frozenFileEvidence: frozen } : {}),
      input: { ...execution, providerId: active.prepared.providerId,
        providerIdentities: active.prepared.parentStartInput.providerIdentities,
        outcome, error: message, ending,
        deliveryAttempt, projection: { kind: "writer-staged" } },
    });
    if (result.kind !== "committed" && result.kind !== "accepted") throw new Error("Failed worker dispatch terminal did not commit");
    this.collectWorkerFileEvidence(active);
    this.publishWorkerPersistence(active, result);
    active.terminalCommitted = true;
    active.terminalOutcome = outcome;
    this.turnRuntime.terminalize(execution.threadId, execution.executionId, outcome);
    await this.releaseWorkerTurn(active);
  }

  private async handleWorkerDeliveryFailure(
    routing: { threadId: string; turnId: string; executionId: string; deliveryAttempt: number },
    error: Error,
  ): Promise<void> {
    const active = this.lifecycles.workerFor(routing);
    if (!active || active.execution.turnId !== routing.turnId
      || active.deliveryAttempt !== routing.deliveryAttempt || active.ending) return;
    // Stop intentionally closes this exact route before the provider's final callbacks settle.
    if ((active.stopInProgress || active.stopRequested) && isRetiredWorkerDelivery(error)) return;
    active.deliveryFailed = true;
    await this.endWorkerTurn(active, () => this.failWorkerDelivery(active, error));
  }

  private async failWorkerDelivery(active: WorkerOwnedTurn, error: Error): Promise<void> {
    const { execution, deliveryAttempt } = active;
    logger.error("Worker-owned canonical delivery failed", { threadId: execution.threadId,
      executionId: execution.executionId, deliveryAttempt, error: error.message });
    await this.failWorkerDispatch(active, error);
  }

  /** Terminalize setup failures while preserving an explicit user-stop winner. */
  private async failPreparedTurnDispatch(prepared: PreparedTurnDispatch, error: unknown): Promise<void> {
    const stopping = this.stopOperationsByThread.get(prepared.lease.threadId);
    if (stopping && this.turnGenerations.get(prepared.lease.threadId) === prepared.lease.generation) {
      // Stop owns finalization even while its terminal write is still pending.
      await stopping;
    }
    const runtime = this.turnRuntime.snapshot(prepared.lease.threadId);
    const cancelled = runtime?.turnExecutionId === prepared.lease.turnExecutionId
      && runtime.phase === "cancelled"
      && !this.mutationReservations.owns(prepared.lease.threadId, prepared.lease.mutationReservationToken, "activeTurn");
    if (cancelled) {
      await this.resolveAbandonedEvidence(prepared.lease.threadId);
      await this.turnAdmissions.rollbackCommandEffect(prepared.commandEffect);
      this.releaseTurnAdmission(prepared.lease);
      return;
    }
    return this.failWorkerPreparedDispatch(prepared, error);
  }

  private async failWorkerPreparedDispatch(prepared: PreparedTurnDispatch, error: unknown): Promise<never> {
    if (this.turnDispatchByThread.get(prepared.lease.threadId)?.dispatchStarted) throw error;
    const execution = this.executionFor(prepared);
    if (!this.lifecycles.workerFor(execution)) {
      const user = prepared.parentStartInput.userMessage;
      this.fileEvidence?.expectUnsent(execution, user.kind === "create" && user.systemNotice?.kind === "provider-turn");
    }
    const finished = await this.finishUnsentWorkerTurn(prepared.lease.threadId, prepared.lease.turnExecutionId)
      .catch((finishError: unknown) => { this.fileEvidence?.forget(execution); throw finishError; });
    if (!finished) this.fileEvidence?.forget(execution);
    this.turnRuntime.terminalize(prepared.lease.threadId, prepared.lease.turnExecutionId, "errored");
    this.clearTurnDispatch(prepared.lease.threadId);
    this.trackSessionEnded(prepared.lease.threadId, prepared.lease.turnExecutionId);
    this.releaseTurnAdmission(prepared.lease);
    await this.turnAdmissions.rollbackCommandEffect(prepared.commandEffect);
    throw error;
  }

  /** Finish a committed parent start that never reached provider dispatch. */
  private async finishUnsentWorkerTurn(
    threadId: string,
    executionId: string,
    terminal: UnsentWorkerTerminal = { outcome: "errored" },
    onDetachedRelease?: () => void,
  ): Promise<boolean | "detached"> {
    const worker = this.workerRuntime;
    const owned = worker?.owner.current(threadId);
    if (!worker || !owned?.started || owned.execution.executionId !== executionId) return false;
    const active = this.lifecycles.workerFor(owned.execution);
    const execution = owned.execution;
    const result = await this.submitUnsentWorkerFinish(worker, execution, active, terminal);
    if (!result) return true;
    if (!isAcceptedWorkerResult(result)) throw new Error("Unsent worker turn did not reach terminal acceptance");
    this.publishUnsentFinish(execution, active, result);
    // Set the saved outcome before release, whose recovery would otherwise claim the turn as interrupted.
    this.turnRuntime.terminalize(threadId, executionId, terminal.outcome);
    return this.settleUnsentRelease(active, terminal.outcome, this.releaseUnsentWorkerTurn(worker, execution, active), onDetachedRelease);
  }

  /** Stop returns once its ending is published; the next send waits on this release instead. */
  private async settleUnsentRelease(active: WorkerOwnedTurn | undefined, outcome: UnsentWorkerTerminal["outcome"],
    release: Promise<void>, onReleased: (() => void) | undefined): Promise<true | "detached"> {
    if (!active || !onReleased) {
      await release;
      return true;
    }
    active.terminalCommitted = true;
    active.terminalOutcome = outcome;
    active.releaseStarted = true;
    active.releasing = release;
    active.terminalRelease = release.then(onReleased);
    void active.terminalRelease.catch((error: unknown) => logger.error("Unsent terminal release failed",
      { threadId: active.execution.threadId, error: String(error) }));
    return "detached";
  }

  private async releaseUnsentWorkerTurn(worker: WorkerOwnedTurnRuntime, execution: ExecutionIdentity,
    active: WorkerOwnedTurn | undefined): Promise<void> {
    await this.fileEvidence?.collected(execution);
    try {
      await worker.providerEvents.retire(execution);
      await worker.owner.release(execution);
    } catch (error) {
      // The ending is already saved, so recovery keeps it and frees the worker slot; the turn is then
      // fully released and the thread must unlock. Only a failed recovery leaves the thread held.
      logger.error("Unsent worker release failed; recovering the turn", { threadId: execution.threadId,
        executionId: execution.executionId, error: error instanceof Error ? error.message : String(error) });
      await worker.recoverRejected(execution);
    }
    this.retireUnsentFiles(execution, active);
    this.lifecycles.end(execution);
  }

  private async submitUnsentWorkerFinish(
    worker: WorkerOwnedTurnRuntime,
    execution: ExecutionIdentity,
    active: WorkerOwnedTurn | undefined,
    terminal: UnsentWorkerTerminal,
  ): Promise<ExecutionWorkerResult | null> {
    try {
      return await worker.owner.submit(execution, this.unsentFinishCommand(execution, active, terminal));
    } catch (error) {
      await worker.recoverRejected(execution);
      logger.error("Unsent worker turn recovered after rejected finish", { threadId: execution.threadId,
        error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }

  private unsentFinishCommand(
    execution: ExecutionIdentity,
    active: WorkerOwnedTurn | undefined,
    terminal: UnsentWorkerTerminal,
  ): Extract<ExecutionWorkCommand, { kind: "finish-from-state" }> {
    const { outcome } = terminal;
    const frozen = this.prepareUnsentEvidence(execution, active, outcome);
    const providerId = active?.prepared.providerId
      ?? this.runtimePersistence.load(execution.threadId)?.provider ?? "codex";
    return {
      kind: "finish-from-state", outcome,
      input: { ...execution, providerId,
      providerIdentities: active?.prepared.parentStartInput.providerIdentities ?? [],
      outcome, projection: { kind: "writer-staged" },
      ...unsentTerminalFields(terminal, providerId),
      ...(active ? { deliveryAttempt: active.deliveryAttempt } : {}) },
      ...(frozen ? { frozenFileEvidence: frozen } : {}),
    };
  }

  private publishUnsentFinish(execution: ExecutionIdentity, active: WorkerOwnedTurn | undefined,
    result: Extract<ExecutionWorkerResult, { kind: "committed" | "accepted" }>): void {
    if (active) this.collectWorkerFileEvidence(active);
    if (result.kind === "committed" && result.terminalPersistence) publishTurnPersisted(execution, result.terminalPersistence);
  }

  private retireUnsentFiles(execution: ExecutionIdentity, active: WorkerOwnedTurn | undefined): void {
    if (active) this.requireWorkerFiles().retire(execution.threadId, execution.executionId, active.deliveryAttempt);
  }

  private prepareUnsentEvidence(execution: ExecutionIdentity, active: WorkerOwnedTurn | undefined, outcome: "errored" | "cancelled") {
    const frozen = this.unsentFileEvidence(execution, active, outcome);
    if (frozen) this.fileEvidence?.expect(execution, frozen);
    else {
      const message = active?.prepared.parentStartInput.userMessage;
      this.fileEvidence?.expectUnsent(execution, message?.kind === "create" && message.systemNotice?.kind === "provider-turn");
    }
    return frozen;
  }

  private unsentFileEvidence(
    execution: ExecutionIdentity,
    active: WorkerOwnedTurn | undefined,
    outcome: "errored" | "cancelled",
  ): ReturnType<ExecutionFileEvidenceCoordinator["seal"]> {
    return active ? this.requireWorkerFiles().seal({ ...execution,
      deliveryAttempt: active.deliveryAttempt, outcome }) : null;
  }

  /** Start a prepared first-turn command and report whether a provider turn admitted it. */
  private sendInitialMessageAndSnapshot(
    command: SendMessageCommand,
    onError: (error: unknown) => Promise<void>,
    canReserve?: () => boolean,
  ): Effect.Effect<{ runtimeSnapshot: TurnRuntimeSnapshot; providerAdmitted: boolean; failed: boolean }, unknown> {
    return Effect.gen({ self: this }, function* () {
      let providerAdmitted = false;
      let resolveStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        resolveStarted = resolve;
      });
      const send = this.sendMessage({
        ...command,
        onTurnStarted: () => {
          if (command.planImplement) return;
          providerAdmitted = true;
          resolveStarted();
        },
        onAdmissionComplete: (turnAdmitted) => {
          command.onAdmissionComplete?.(turnAdmitted);
          if (!command.planImplement) return;
          providerAdmitted = turnAdmitted;
          resolveStarted();
        },
      }, canReserve);
      // A send can fail after its started signal wins; keep that failure handler owned until the layer closes.
      const finished = this.resources.run(this.effectRunner, Effect.gen(function* () {
        const result = yield* Effect.result(Effect.tryPromise({ try: () => send, catch: (error) => error }));
        if (Result.isFailure(result)) {
          yield* Effect.tryPromise({ try: () => onError(result.failure), catch: (error) => error });
          return "failed" as const;
        }
        return "finished" as const;
      }));
      const outcome = yield* Effect.tryPromise({ try: () => Promise.race([
        started.then(() => "started" as const),
        finished,
      ]), catch: (error) => error });
      return {
        runtimeSnapshot: this.turnRuntime.snapshot(command.threadId) ?? {
          threadId: command.threadId,
          turnExecutionId: null,
          phase: "idle",
        },
        providerAdmitted,
        failed: outcome === "failed",
      };
    });
  }

  /**
   * Stop exact active turn. Provider teardown is detached so a slow or wedged
   * provider cannot hold the RPC; `stopProviderBounded` still bounds the settle
   * and evicts the pooled session in the background.
   */
  private stopSessionInternal(threadId: string, stop: TurnStopCause): Promise<AgentStopResult> {
    return this.resources.run(this.effectRunner, Effect.gen({ self: this }, function* () {
      const unsaved = yield* Effect.tryPromise({ try: () => this.stopUnsavedTurn(threadId, stop), catch: (error) => error });
      if (unsaved) return unsaved;
      const prepared = this.prepareStop(threadId, stop);
      if (isRunningRuntime(prepared.runtime) && prepared.dispatchState === "not-dispatched") {
        this.lifecycles.recordStopBeforeSend(threadId, prepared.runtime.turnExecutionId!, prepared.stop);
      }
      const owned = this.workerRuntime?.owner.current(threadId);
      if (owned?.started && owned.execution.executionId === prepared.runtime.turnExecutionId) {
        return yield* this.stopWorkerSession(prepared);
      }
      if (!isRunningRuntime(prepared.runtime)) return this.alreadyTerminal(prepared);
      void this.stopProviderForTurn(prepared).catch((error: unknown) => {
        logger.warn("Provider teardown failed after user stop", {
          threadId: prepared.threadId,
          providerId: prepared.providerId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
      return yield* Effect.tryPromise({ try: () => this.finalizeStoppedTurn(prepared), catch: (error) => error });
    }));
  }

  /** No provider stop here: the unsaved-turn exit already stops the agent. */
  private async stopUnsavedTurn(threadId: string, stop: TurnStopCause): Promise<AgentStopResult | undefined> {
    const status = await this.workerRuntime?.progress?.stopUnsavedTurn(threadId, stop);
    return status ? { ...this.alreadyTerminal(this.prepareStop(threadId, stop)), status } : undefined;
  }

  private stopWorkerSession(prepared: PreparedStop): Effect.Effect<AgentStopResult, unknown> {
    return Effect.gen({ self: this }, function* () {
      const executionId = prepared.runtime.turnExecutionId!;
      const active = this.lifecycles.worker(prepared.threadId);
      if (!active || !this.turnDispatchByThread.get(prepared.threadId)?.dispatchStarted) {
        // A repeated Stop must not finish the turn a second time while the first release runs.
        if (active?.terminalCommitted) return this.alreadyTerminal(prepared);
        const ended = () => {
          this.trackSessionEnded(prepared.threadId, executionId);
          this.clearTurnDispatch(prepared.threadId);
        };
        const finished = yield* Effect.tryPromise({ try: () => this.finishUnsentWorkerTurn(prepared.threadId, executionId, { outcome: "cancelled", stop: prepared.stop }, ended), catch: (error) => error });
        this.turnRuntime.terminalize(prepared.threadId, executionId, "cancelled");
        if (finished !== "detached") ended();
        return this.cancelledWorkerStop(prepared);
      }
      if (active.ending) {
        yield* Effect.tryPromise({ try: () => active.ending!, catch: (error) => error });
        return this.alreadyTerminal(prepared);
      }
      if (!isRunningRuntime(prepared.runtime)) {
        yield* Effect.tryPromise({ try: () => this.releaseWorkerTurn(active), catch: (error) => error });
        return this.alreadyTerminal(prepared);
      }
      active.stopInProgress = true;
      this.requireWorkerFiles().fence(prepared.threadId, executionId, active.deliveryAttempt);
      const drained = yield* Effect.forkChild(this.fenceWorkerProvider(active.provider, active.execution, active.deliveryAttempt, true), { startImmediately: true });
      void this.stopWorkerProvider(prepared, active.provider).catch((error: unknown) => {
        logger.warn("Worker-owned provider stop interrupted", { threadId: prepared.threadId, error: String(error) });
      });
      return yield* Effect.gen({ self: this }, function* () {
        const completed = yield* Effect.result(this.completeWorkerStop(prepared, active, Fiber.join(drained)));
        if (Result.isFailure(completed)) return yield* Effect.tryPromise({
          try: () => this.failWorkerStop(prepared, active.execution, completed.failure), catch: (error) => error,
        });
        return completed.success;
      }).pipe(Effect.ensuring(Effect.sync(() => { active.stopInProgress = false; })));
    });
  }

  /**
   * When another release, the saving exit's, freed the worker, that release ends the turn and Stop has nothing left
   * to do; a release still under way counts only once it succeeds. Otherwise recovery ends the turn.
   */
  private async failWorkerStop(prepared: PreparedStop, execution: ExecutionIdentity, error: unknown): Promise<AgentStopResult> {
    const worker = this.requireWorkerRuntime();
    const owned = worker.owner.current(execution.threadId);
    const releasedByAnother = error instanceof ExecutionReleaseUnderWay
      ? await error.released.then(() => true, () => false)
      : !owned || !sameExecution(owned.execution, execution);
    if (releasedByAnother) return this.alreadyTerminal(prepared);
    await worker.recoverRejected(execution);
    throw error;
  }

  private completeWorkerStop(
    prepared: PreparedStop,
    active: WorkerOwnedTurn,
    drained: Effect.Effect<void, unknown>,
  ): Effect.Effect<AgentStopResult, unknown> {
    return Effect.gen({ self: this }, function* () {
      yield* drained;
      if (active.terminalCommitted) {
        active.stopInProgress = false;
        yield* Effect.tryPromise({ try: () => this.releaseWorkerTurn(active), catch: (error) => error });
        return this.alreadyTerminal(prepared);
      }
      if (!active.stopRequested) {
        const stopped = yield* Effect.tryPromise({ try: () => this.requireWorkerRuntime().owner.stop(active.execution, NodeCrypto.randomUUID()), catch: (error) => error });
        if (stopped.kind !== "committed" && stopped.kind !== "accepted") throw new Error("Worker stop request did not commit");
        active.stopRequested = true;
      }
      const frozen = this.sealOptionalFileEvidence(active, "cancelled");
      yield* Effect.tryPromise({ try: () => this.finishWorkerTurn(active, frozen, { outcome: "cancelled", ending: { stop: prepared.stop } }), catch: (error) => error });
      return this.cancelledWorkerStop(prepared);
    });
  }

  private async finishWorkerTurn(
    active: WorkerOwnedTurn,
    frozen: ReturnType<ExecutionFileEvidenceCoordinator["seal"]>,
    terminal: { outcome: "cancelled" | "interrupted"; ending: TurnEndingCause },
  ): Promise<void> {
    if (frozen) this.fileEvidence?.expect(active.execution, frozen);
    else this.fileEvidence?.expectUnsent(active.execution, true);
    const result = await this.requireWorkerRuntime().owner.submit(active.execution, {
      kind: "finish-from-state", outcome: terminal.outcome, ...(frozen ? { frozenFileEvidence: frozen } : {}),
      input: { ...active.execution, providerId: active.prepared.providerId,
        providerIdentities: active.prepared.parentStartInput.providerIdentities,
        ...terminal, deliveryAttempt: active.deliveryAttempt,
        projection: { kind: "writer-staged" } },
    });
    if (result.kind !== "committed" && result.kind !== "accepted") throw new Error("Worker terminal did not commit");
    this.collectWorkerFileEvidence(active);
    this.publishWorkerPersistence(active, result);
    active.terminalCommitted = true;
    active.terminalOutcome = terminal.outcome;
    this.turnRuntime.terminalize(active.execution.threadId, active.execution.executionId, terminal.outcome);
    active.stopInProgress = false;
    if (terminal.outcome !== "cancelled") return this.releaseWorkerTurn(active);
    active.terminalRelease = this.releaseWorkerTurn(active);
    void active.terminalRelease.catch((error: unknown) => logger.error("Terminal release failed", { threadId: active.execution.threadId, error: String(error) }));
  }

  private collectWorkerFileEvidence(active: WorkerOwnedTurn): void {
    if (active.fileCollectionStarted) return;
    active.fileCollectionStarted = true;
    void this.requireWorkerRuntime().owner.submit(active.execution, { kind: "collect-files" }).then((result) => {
      this.fileEvidence?.tracked(active.execution, result.kind === "files-collected" ? result.fileEvidence ?? "lost" : "lost");
    }, () => this.fileEvidence?.tracked(active.execution, "lost"));
  }

  private cancelledWorkerStop(prepared: PreparedStop): AgentStopResult {
    return { threadId: prepared.threadId, turnExecutionId: prepared.runtime.turnExecutionId,
      snapshot: this.turnRuntime.snapshot(prepared.threadId) ?? prepared.runtime,
      status: "cancelled", dispatchState: prepared.dispatchState };
  }

  private stopWorkerProvider(prepared: StopTarget, provider: WorkerOwnedTurn["provider"]): Promise<void> {
    this.resources.start(this.effectRunner, Effect.tryPromise({ try: () => Promise.resolve(this.featureEffects.stopDescendants(prepared.threadId)), catch: (error) => error }).pipe(Effect.match({
      onSuccess: () => {}, onFailure: (error) => {
      logger.warn("Worker-owned descendant stop failed", { threadId: prepared.threadId,
        error: error instanceof Error ? error.message : String(error) });
      },
    })));
    return this.resources.run(this.effectRunner, this.waitForProviderStop(
      provider.stopSession(prepared.sessionId).pipe(Effect.mapError((error: { readonly cause: unknown }) => error.cause)),
    ).pipe(Effect.match({ onSuccess: (timedOut) => {
      if (timedOut) this.evictUnresponsiveSession(prepared);
    }, onFailure: (error) => {
      this.evictUnresponsiveSession(prepared);
      logger.warn("Worker-owned provider stop failed", { threadId: prepared.threadId,
        error: error instanceof Error ? error.message : String(error) });
    } })));
  }

  /** Provider teardown can be uninterruptible; its cleanup must not extend the caller's stop deadline. */
  private waitForProviderStop(stop: Effect.Effect<void, unknown>): Effect.Effect<boolean, unknown> {
    return Effect.acquireUseRelease(
      Effect.forkDetach(stop, { startImmediately: true }),
      (fiber) => Effect.raceFirst(
        Effect.flatMap(Fiber.await(fiber), (exit) => Exit.isSuccess(exit)
          ? Effect.succeed(false)
          : Cause.hasInterruptsOnly(exit.cause) ? Effect.succeed(true) : Effect.failCause(exit.cause)),
        this.resources.sleep(PROVIDER_STOP_SETTLE_TIMEOUT_MS).pipe(Effect.as(true)),
      ),
      (fiber) => Effect.sync(() => fiber.interruptUnsafe()),
    );
  }

  private prepareStop(threadId: string, stop: TurnStopCause): PreparedStop {
    const reservationToken = this.activeMutationReservations.get(threadId);
    const runtime = this.turnRuntime.snapshot(threadId) ?? idleRuntime(threadId);
    const dispatch = this.turnDispatchByThread.get(threadId);
    const reservation = reservationToken ? this.mutationReservations.get(threadId) : undefined;
    const dispatchState = stopDispatchState(runtime, dispatch?.dispatchStarted, reservation?.state);
    if (reservationToken) this.mutationReservations.transition(threadId, reservationToken, "activeTurn", "stopping");
    return {
      threadId,
      sessionId: `mcode-${threadId}`,
      providerId: this.activeProviderId(threadId),
      reservationToken,
      dispatchState,
      runtime,
      stop,
    };
  }

  private stopProviderForTurn(prepared: PreparedStop): Promise<void> {
    return this.resources.run(this.effectRunner, Effect.gen({ self: this }, function* () {
      yield* Effect.tryPromise({ try: () => Promise.resolve(this.featureEffects.stopDescendants(prepared.threadId)), catch: (error) => error });
      if (prepared.dispatchState !== "not-dispatched") yield* this.stopProviderBounded(prepared);
      this.clearTurnDispatch(prepared.threadId);
    }));
  }

  /**
   * Bound provider cancellation so a wedged provider cannot pin the turn in
   * "stopping" forever, which would suppress every later terminal event.
   */
  private stopProviderBounded(prepared: PreparedStop): Effect.Effect<void, unknown> {
    return Effect.gen({ self: this }, function* () {
      const timedOut = yield* this.waitForProviderStop(this.stopProvider(prepared));
      if (!timedOut) return;
      logger.warn("Provider stopSession did not settle; finalizing turn as cancelled", {
        threadId: prepared.threadId,
        providerId: prepared.providerId,
        sessionId: prepared.sessionId,
        timeoutMs: PROVIDER_STOP_SETTLE_TIMEOUT_MS,
      });
      this.evictUnresponsiveSession(prepared);
    });
  }

  /** Drop a pooled session whose provider ignored cancellation so the next turn respawns fresh. */
  private evictUnresponsiveSession(prepared: StopTarget): void {
    const providerId = prepared.providerId;
    if (!providerId) return;
    if (this.turnRuntime.snapshot(prepared.threadId)?.turnExecutionId !== prepared.runtime.turnExecutionId) return;
    void (async () => {
      const provider = this.nativeProviders.resolve(providerId);
      await this.evictPooledSession(provider, prepared.sessionId);
    })().catch((error: unknown) => {
      logger.warn("Failed to evict unresponsive provider session", {
        threadId: prepared.threadId,
        providerId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private stopProvider(prepared: PreparedStop): Effect.Effect<void, unknown> {
    return Effect.gen({ self: this }, function* () {
      if (!prepared.providerId) return;
      const stopped = yield* Effect.result(this.nativeProviders.resolve(prepared.providerId).stopSession(prepared.sessionId).pipe(Effect.mapError((error: { readonly cause: unknown }) => error.cause)));
      if (Result.isFailure(stopped)) {
        const error = stopped.failure;
        const current = this.turnRuntime.snapshot(prepared.threadId) ?? idleRuntime(prepared.threadId);
        // Detached teardown belongs to the stopped execution, never a newer turn.
        if (current.turnExecutionId !== prepared.runtime.turnExecutionId) return;
        if (!isRunningRuntime(current)) {
          // The turn already finalized as cancelled; a session that failed
          // teardown is untrusted, so evict it rather than reuse it.
          if (current.phase === "cancelled") this.evictUnresponsiveSession(prepared);
          return;
        }
        if (prepared.reservationToken) {
          this.mutationReservations.transition(prepared.threadId, prepared.reservationToken, "stopping", "activeTurn");
        }
        this.lifecycles.clearPooledEviction(prepared.threadId);
        logger.warn("Provider stopSession failed", { threadId: prepared.threadId, providerId: prepared.providerId, error: error instanceof Error ? error.message : String(error) });
        return yield* Effect.fail(error);
      }
    });
  }

  private async finalizeStoppedTurn(prepared: PreparedStop): Promise<AgentStopResult> {
    const current = this.turnRuntime.snapshot(prepared.threadId) ?? prepared.runtime;
    if (!ownsStoppedExecution(current, prepared.runtime.turnExecutionId)) return this.alreadyTerminal(prepared);
    if (!this.turnRuntime.terminalize(prepared.threadId, prepared.runtime.turnExecutionId!, "cancelled")) {
      return this.alreadyTerminal(prepared);
    }
    this.clearTurnDispatch(prepared.threadId);
    this.clearTurnEndedState(prepared.threadId);
    await this.runtimePersistence.recordTurnOutcome(prepared.threadId, "cancelled");
    await this.runtimePersistence.setRuntimeStatus(prepared.threadId, "paused");
    broadcast("thread.status", { threadId: prepared.threadId, status: "paused" });
    this.trackSessionEnded(prepared.threadId, prepared.runtime.turnExecutionId);
    return {
      threadId: prepared.threadId,
      turnExecutionId: prepared.runtime.turnExecutionId,
      snapshot: this.turnRuntime.snapshot(prepared.threadId) ?? idleRuntime(prepared.threadId),
      status: "cancelled",
      dispatchState: prepared.dispatchState,
    };
  }

  /**
   * Reports the thread's runtime as it is now, not as `prepareStop` saw it: the turn can end
   * by itself while the stop waits on its events, and a client that applies the earlier running
   * snapshot shows the turn as stopping forever.
   */
  private alreadyTerminal(prepared: PreparedStop): AgentStopResult {
    this.clearTurnDispatch(prepared.threadId);
    const snapshot = this.turnRuntime.snapshot(prepared.threadId) ?? idleRuntime(prepared.threadId);
    return {
      threadId: prepared.threadId,
      turnExecutionId: snapshot.turnExecutionId,
      snapshot,
      status: "already-terminal",
      dispatchState: prepared.dispatchState,
    };
  }

  /** Atomically reserve the first accepted send for one thread. */
  private reserveTurn(threadId: string): boolean {
    if (this.activeSessionIds.has(threadId)) return false;
    this.activeSessionIds.add(threadId);
    return true;
  }

  /** Get all currently active thread IDs. */
  private activeThreadIds(): string[] {
    return this.turnRuntime.runningThreadIds();
  }

  /** Return authoritative per-thread runtime snapshots for reconnect hydration. */
  private runtimeSnapshots(): TurnRuntimeSnapshot[] {
    return this.turnRuntime.snapshots().map((snapshot) => ({
      ...snapshot,
      savingStatuses: [...this.workerRuntime?.progress?.savingStatuses(snapshot.threadId) ?? []],
    }));
  }

  /** Normalize one provider event once at the production provider boundary. */
  normalize(event: AgentEvent): AgentEvent | undefined {
    const normalized = this.turnRuntime.normalizeEvent(event);
    if (!normalized) this.warnDroppedTerminal(event);
    return normalized;
  }

  /** Surface a terminal event normalization dropped while its turn still runs. */
  private warnDroppedTerminal(event: AgentEvent): void {
    const terminal = event.type === AgentEventType.TurnComplete
      || event.type === AgentEventType.Error
      || (event.type === AgentEventType.Ended && event.outcome !== undefined);
    if (!terminal) return;
    const snapshot = this.turnRuntime.snapshot(event.threadId);
    if (!snapshot || !isRunningRuntime(snapshot)) return;
    logger.warn("Terminal provider event dropped for a still-running turn", {
      threadId: event.threadId,
      type: event.type,
      eventExecutionId: event.turnExecutionId ?? null,
      runtimeExecutionId: snapshot.turnExecutionId,
      runtimePhase: snapshot.phase,
    });
  }

  /**
   * Track that a session has ended. No-ops if the session was not active.
   * If this was the last active session, signals idle to MemoryPressureService.
   */
  private trackSessionEnded(threadId: string, executionId?: string | null): void {
    if (this.activeSessionIds.delete(threadId)) {
      this.memoryPressureService.markIdle(threadId);
    }
    if (executionId) {
      const resolve = this.runtimeReleaseCallbacks.get(executionId);
      if (resolve) {
        this.runtimeReleaseCallbacks.delete(executionId);
        resolve();
      }
    }
    const reservationToken = this.turnDispatchByThread.get(threadId)?.mutationReservationToken;
    this.releaseMutationReservation(threadId, reservationToken);
    for (const listener of this.runtimeReleaseListeners) listener(threadId);
  }

  /** Clear resources that belong to a turn after terminal handling owns the outcome. */
  private clearTurnEndedState(threadId: string): void {
    this.threadControlMcp?.revoke(`mcode-${threadId}`);
    this.scopedPreGrant.clear(threadId);
    this.featureEffects.clearTurn(threadId);
  }

  /** Release the shared mutation token without forcing provider-session teardown. */
  private releaseMutationReservation(threadId: string, reservationToken?: string): void {
    const currentToken = this.activeMutationReservations.get(threadId);
    const token = reservationToken ?? currentToken;
    if (token && currentToken === token) {
      this.activeMutationReservations.delete(threadId);
      this.mutationReservations.release(threadId, token);
    }
  }

  /** Check exact runtime and reservation ownership before setup crosses an async boundary. */
  private ownsActiveTurnExecution(
    threadId: string,
    turnExecutionId: string,
    reservationToken: string,
  ): boolean {
    const runtime = this.turnRuntime.snapshot(threadId);
    return runtime?.turnExecutionId === turnExecutionId
      && (runtime.phase === "running" || runtime.phase === "finalizing")
      && this.mutationReservations.owns(threadId, reservationToken, "activeTurn");
  }

  private getCurrentTurnDispatch(
    threadId: string,
    identity?: TurnDispatchIdentity,
  ): (typeof this.turnDispatchByThread extends Map<string, infer T> ? T : never) | null {
    const dispatch = this.turnDispatchByThread.get(threadId);
    if (!dispatch) return null;
    if (identity
      && (dispatch.mutationReservationToken !== identity.mutationReservationToken
        || dispatch.generation !== identity.generation)) {
      return null;
    }
    if (!this.mutationReservations.owns(threadId, dispatch.mutationReservationToken, "activeTurn")) {
      return null;
    }
    return dispatch;
  }

  private turnDispatchIdentity(dispatch: {
    mutationReservationToken: string;
    generation: number;
  }): TurnDispatchIdentity {
    return {
      mutationReservationToken: dispatch.mutationReservationToken,
      generation: dispatch.generation,
    };
  }

  /** Keep teardown private during pooled-session replacement or an explicit stop. */
  shouldSuppressTurnEnded(threadId: string): boolean {
    if (this.lifecycles.evictingPooledSession(threadId)) return true;
    const state = this.mutationReservations.get(threadId)?.state;
    return state === "stopping" || state === "moving";
  }

  /** Keep the previous pooled session's completion from ending the replacement turn. */
  shouldSuppressTurnComplete(threadId: string): boolean {
    return this.lifecycles.evictingPooledSession(threadId) || this.mutationReservations.get(threadId)?.state === "moving";
  }

  /** Evict all pooled native sessions while the caller holds the relocation reservation. */
  async evictThreadProviderSessions(threadId: string): Promise<void> {
    const providers = this.nativeProviders.resolveAll();
    const results = await Promise.allSettled(providers.map((provider) => this.evictPooledSession(provider, `mcode-${threadId}`)));
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  }

  private clearTurnDispatch(
    threadId: string,
    identity?: TurnDispatchIdentity,
    preserveCommandEffect = false,
  ): boolean {
    const dispatch = this.turnDispatchByThread.get(threadId);
    if (identity && (!dispatch
      || dispatch.mutationReservationToken !== identity.mutationReservationToken
      || dispatch.generation !== identity.generation)) {
      return false;
    }
    this.lifecycles.clearPooledEviction(threadId);
    this.turnDispatchByThread.delete(threadId);
    if (!preserveCommandEffect) this.turnAdmissions.completeCommandEffect(dispatch?.commandEffect ?? null);
    return true;
  }

  /**
   * Evicts a pooled provider session and waits for its subprocess to unwind so
   * any trailing `Ended` from teardown is emitted while suppression is still armed.
   */
  private evictPooledSession(
    provider: NativeAgentProvider<{ readonly _tag: string; readonly cause: unknown }> & Partial<Pick<NativeClaudeProviderBoundary, "waitForSessionExit">>,
    sessionName: string,
  ): Promise<void> {
    return this.resources.run(this.effectRunner, Effect.gen({ self: this }, function* () {
      const waitForSessionExit = provider.waitForSessionExit?.bind(provider);
      if (!isNativeSessionEvictable<{ readonly _tag: string; readonly cause: unknown }>(provider)) return;
      const discard: Effect.Effect<void, { readonly cause: unknown }> = provider.discardSession(sessionName);
      yield* discard.pipe(Effect.mapError((error) => error.cause));
      if (waitForSessionExit) {
        yield* waitForSessionExit(sessionName, 5000).pipe(Effect.mapError((error) => error.cause));
      }
    }));
  }

  /** Subscribe to provider ingress after the service has assembled its event pipeline. */
  private initializeProviderEvents(): void {
    if (this.initialized) return;
    this.initialized = true;
    this.resources.bindController(() => {
      const unsubscribe = this.memoryPressureService.onPressureChange((snapshot) => {
        this.handleMemoryPressure(snapshot);
      });
      const providers = this.nativeProviders.resolveAll().filter(isCopilotBoundary);
      for (const provider of providers) {
        provider.setCanonicalTurnDeliveryFailureHandler((routing, error) => this.handleWorkerDeliveryFailure(routing, error));
      }
      return () => {
        unsubscribe();
        for (const provider of providers) provider.setCanonicalTurnDeliveryFailureHandler(async () => {});
      };
    }, this.effectRunner);

    this.providerEventIngress.start(this.nativeProviders, this.turnEventPipeline);
  }

  private handleMemoryPressure(snapshot: MemoryPressureSnapshot): void {
    const truncateOutput = snapshot.level !== "normal";
    for (const provider of this.nativeProviders.resolveAll()) {
      const memoryAware: NativeAgentProvider<{ readonly _tag: string }> & Partial<Pick<NativeCodexProviderBoundary, "setOutputTruncationMode" | "shedMemoryPressure">> = provider;

      memoryAware.setOutputTruncationMode?.(truncateOutput);
      if (snapshot.level === "normal" || typeof memoryAware.shedMemoryPressure !== "function") {
        continue;
      }
      void this.resources.run(this.effectRunner, memoryAware.shedMemoryPressure(snapshot.level, (threadId) => this.activeSessionIds.has(threadId)).pipe(Effect.mapError((error) => error.cause))).catch((err: unknown) => {
        logger.warn("Provider memory-pressure shedding failed", {
          level: snapshot.level,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }

  /**
   * Admit a complete turn command, then retain only runtime-owned provider dispatch.
   */
  async sendMessage(command: SendMessageCommand, canReserve?: () => boolean): Promise<void> {
    await this.awaitEndedTurnRelease(command.threadId);
    const admitted = await this.turnAdmissions.admit(command, this.runtimeAdmissionAuthority(), canReserve);
    if (admitted.kind !== "dispatch") return;
    if (isUserSentTurn(command)) {
      const key = { providerId: admitted.providerId, threadId: command.threadId };
      const stamp = this.occupancy.stamp(key);
      if (stamp) this.occupancy.userMessaged(key, stamp);
    }
    await this.dispatchPreparedTurn(admitted);
  }

  /**
   * Admit a turn the provider started by itself, such as Claude replying to a
   * finished background task. It runs the user-turn admission pipeline with
   * `notice` as the opening line, binds the worker route, and returns the
   * server-minted routing; the provider is already running the turn, so nothing
   * is dispatched to it.
   */
  async openProviderTurn(request: { threadId: string; notice: string }): Promise<ProviderTurnOpening> {
    await this.awaitEndedTurnRelease(request.threadId);
    const declined = this.declineProviderTurn(request.threadId);
    if (declined) return declined;
    let admitted: Awaited<ReturnType<TurnAdmissionDispatchCoordinator["admit"]>>;
    try {
      admitted = await this.turnAdmissions.admit({
        threadId: request.threadId,
        content: request.notice,
        providerOriginated: true,
        permissionMode: "default",
      }, this.runtimeAdmissionAuthority());
    } catch (error) {
      return this.providerTurnAdmissionFailure(request.threadId, error);
    }
    if (admitted.kind !== "dispatch") return { kind: "declined", reason: "unavailable" };
    try {
      await this.prepareRuntimeDispatch(admitted);
      await this.activatePreparedCommandEffect(admitted);
      this.adoptPreparedProviderDispatch(admitted);
    } catch (error) {
      await this.failPreparedTurnDispatch(admitted, error);
      return { kind: "declined", reason: "unavailable" };
    }
    return { kind: "opened", routing: {
      threadId: admitted.lease.threadId, turnId: admitted.request.turnId,
      executionId: admitted.lease.turnExecutionId, deliveryAttempt: 1,
    } };
  }

  /**
   * A provider can start a turn as soon as its previous one ends, before the server has
   * released that turn. Its committed Ended already frees the thread, so wait for the release
   * instead of declining as busy. A failed release is logged where it runs; admission then reports the thread as held.
   */
  private async awaitEndedTurnRelease(threadId: string): Promise<void> {
    const active = this.lifecycles.worker(threadId);
    if (!active?.terminalCommitted) return;
    await active.terminalRelease?.catch(() => undefined);
  }

  /** Refuse provider turns while the user is stopping the thread, and stop the session as the legacy path did. */
  private declineProviderTurn(threadId: string): Extract<ProviderTurnOpening, { kind: "declined" }> | null {
    const thread = this.runtimePersistence.load(threadId);
    if (!thread) return { kind: "declined", reason: "unavailable" };
    if (this.mutationReservations.get(threadId)?.state !== "stopping") return null;
    this.stopUnadmittedTurn(threadId, this.activeProviderId(threadId), "provider turn while stopping");
    return { kind: "declined", reason: "stopping" };
  }

  private providerTurnAdmissionFailure(threadId: string, error: unknown): Extract<ProviderTurnOpening, { kind: "declined" }> {
    const reason = turnAdmissionFailureReason(error);
    switch (reason) {
      case "busy":
        return { kind: "declined", reason: "busy" };
      case "pending_mutation":
        this.stopUnadmittedTurn(threadId, this.activeProviderId(threadId), "provider turn during pending mutation");
        return { kind: "declined", reason: "busy" };
      case "stopped":
        this.stopUnadmittedTurn(threadId, this.activeProviderId(threadId), "provider turn on stopped thread");
        return { kind: "declined", reason: "stopped" };
      case "unavailable":
      case null:
        logger.warn("Provider turn admission failed", { threadId, error: error instanceof Error ? error.message : String(error) });
        return { kind: "declined", reason: "unavailable" };
    }
  }

  /** Record an adopted turn's dispatch state without sending a prompt the provider never received. */
  private adoptPreparedProviderDispatch(prepared: PreparedTurnDispatch): void {
    this.applyThreadControlLease(prepared.threadControl);
    const dispatch = this.createTurnDispatch(prepared);
    dispatch.dispatchStarted = true;
    this.turnDispatchByThread.set(prepared.lease.threadId, dispatch);
    this.bindClaudeCanonicalDelivery(prepared.provider);
    logger.info("Provider-started turn admitted", { threadId: prepared.lease.threadId, executionId: prepared.lease.turnExecutionId });
  }

  /** Provision a thread through its coordinator, then start its generic first-turn command. */
  createAndSend(command: CreateAndSendCommand, options?: CreateAndSendOptions): Promise<Thread & { runtimeSnapshot: TurnRuntimeSnapshot; warnings?: string[]; queued?: boolean }> {
    return this.resources.run(this.effectRunner, Effect.gen({ self: this }, function* () {
      const created = yield* Effect.tryPromise({ try: () => this.threadCreation.createInitialTurn(command, options), catch: (error) => error });
      if (created.kind === "replay") {
        return {
          ...created.thread,
          runtimeSnapshot: this.turnRuntime.snapshot(created.thread.id) ?? idleRuntime(created.thread.id),
        };
      }
      if (created.kind === "queued") {
        return {
          ...created.thread,
          queued: true,
          runtimeSnapshot: { threadId: created.thread.id, turnExecutionId: null, phase: "idle" },
          ...(created.thread.warnings?.length ? { warnings: created.thread.warnings } : {}),
        };
      }
      return yield* this.dispatchInitialTurn(created);
    }));
  }

  private dispatchInitialTurn(
    created: Extract<CreatedInitialTurn, { kind: "dispatch" }>,
  ): Effect.Effect<Thread & { runtimeSnapshot: TurnRuntimeSnapshot; warnings?: string[] }, unknown> {
    return Effect.gen({ self: this }, function* () {
      yield* Effect.tryPromise({ try: () => this.threadCreation.startInitialAgent(created.startupId), catch: (error) => error });
      const initialDispatch = yield* this.sendInitialMessageAndSnapshot(created.command, async (err) => {
        logger.error("createAndSend initial send failed", {
          threadId: created.thread.id,
          error: err instanceof Error ? err.message : String(err),
        });
        await this.threadCreation.failInitialAgent(created.startupId);
      }, () => this.threadCreation.canAdmitQueuedAgent(created.thread.id, created.startupId));
      // A provider turn finishes the startup through StartupAgentPhaseObserver once the provider answers. A command
      // handled without a provider turn has nothing to wait for, so it finishes the startup here.
      if (!initialDispatch.failed && !initialDispatch.providerAdmitted
        && !(yield* Effect.tryPromise({ try: () => this.threadCreation.settleVetoedAgent(created.startupId), catch: (error) => error }))
        && this.threadCreation.canAdmitQueuedAgent(created.thread.id, created.startupId)) {
        yield* Effect.tryPromise({ try: () => this.threadCreation.completeHandledInitialCommand(created.startupId), catch: (error) => error });
      }
      return {
        ...created.thread,
        runtimeSnapshot: initialDispatch.runtimeSnapshot,
        ...(created.thread.warnings?.length ? { warnings: created.thread.warnings } : {}),
      };
    }).pipe(Effect.tapError(() => Effect.tryPromise({ try: () => this.threadCreation.failInitialAgent(created.startupId), catch: (error) => error })));
  }

  /** Dispatch a queued Turn that the automatic Setup lifecycle claimed after commit. */
  dispatchQueuedAutomaticTurn(
    submission: WorkspaceEnvironmentQueuedTurnSubmission,
  ): Promise<WorkspaceEnvironmentAutomaticSetupDispatch> {
    return this.resources.run(this.effectRunner, Effect.gen({ self: this }, function* () {
      const startupId = yield* Effect.tryPromise({
        try: () => this.threadCreation.startQueuedAgent(submission.threadId), catch: (error) => error,
      });
      if (startupId === null) return { completion: Promise.resolve() };
      let resolveStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        resolveStarted = resolve;
      });
      let resolveCompletion!: () => void;
      const completion = new Promise<void>((resolve) => {
        resolveCompletion = resolve;
      });
      let cancellationWon = false;
      const send = this.sendMessage({
        ...this.turnAdmissions.queuedCommand(submission),
        onTurnStarted: () => {
          if (!submission.planImplement) resolveStarted();
        },
        onAdmissionComplete: () => {
          if (submission.planImplement) resolveStarted();
        },
        onRuntimeReleased: resolveCompletion,
      }, () => {
        const canReserve = this.threadCreation.canAdmitQueuedAgent(submission.threadId, startupId);
        cancellationWon ||= !canReserve;
        return canReserve;
      });
      yield* Effect.tryPromise({
        try: () => Promise.race([
          started,
          send.then(() => {
            if (cancellationWon) return;
            throw new Error(`Queued Turn finished without runtime dispatch: ${submission.threadId}`);
          }),
        ]),
        catch: (error) => error,
      }).pipe(Effect.tapError(() => Effect.tryPromise({
        try: () => this.threadCreation.failInitialAgent(startupId), catch: (error) => error,
      })));
      if (cancellationWon) {
        yield* Effect.tryPromise({
          try: () => this.threadCreation.settleVetoedAgent(startupId), catch: (error) => error,
        });
        return { completion: Promise.resolve() };
      }
      return { completion };
    }));
  }

  /**
   * Stop exact active turn, sharing one in-flight operation per thread.
   * A concurrent caller joins the in-flight operation, so the first caller's stop cause is the one recorded.
   */
  async stopSession(threadId: string, stop: TurnStopCause): Promise<AgentStopResult> {
    const existing = this.stopOperationsByThread.get(threadId);
    if (existing) return existing;
    const operation = this.stopSessionInternal(threadId, stop);
    this.stopOperationsByThread.set(threadId, operation);
    try {
      return await operation;
    } finally {
      if (this.stopOperationsByThread.get(threadId) === operation) {
        this.stopOperationsByThread.delete(threadId);
      }
    }
  }

  /** Stop the active turn and discard any pooled provider session for a deleted thread. */
  async teardownSession(threadId: string): Promise<void> {
    const sessionId = `mcode-${threadId}`;
    const providerId = this.activeProviderId(threadId);
    const wasActive = this.activeSessionIds.has(threadId);

    if (wasActive) {
      await this.stopSession(threadId, { by: "mcode", reason: "thread_deleted" });
    }

    if (!providerId) return;
    let provider: ReturnType<typeof this.nativeProviders.resolve>;
    try {
      provider = this.nativeProviders.resolve(providerId);
    } catch (err) {
      logger.warn("Provider unavailable during thread teardown", {
        threadId,
        providerId,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (isNativeSessionEvictable<{ readonly _tag: string; readonly cause: unknown }>(provider)) {
      await this.evictPooledSession(provider, sessionId);
    } else if (!wasActive) {
      await this.resources.run(this.effectRunner, this.waitForProviderStop(
        provider.stopSession(sessionId).pipe(Effect.mapError((error: { readonly cause: unknown }) => error.cause), Effect.ignore),
      ));
    }
  }

  /** Return narrow runtime capabilities for server-owned diagnostics and recovery infrastructure. */
  runtimeAccess(): AgentRuntimeAccess {
    return {
      activeThreadIds: () => this.activeThreadIds(),
      activeTurnThreadIds: () => [...this.activeSessionIds],
      runtimeSnapshots: () => this.runtimeSnapshots(),
    };
  }

  private drainStoppingWorker(active: WorkerOwnedTurn): Effect.Effect<void, unknown> {
    return Effect.gen({ self: this }, function* () {
      yield* this.fenceWorkerProvider(active.provider, active.execution, active.deliveryAttempt);
      yield* Effect.tryPromise({ try: () => this.providerEventIngress.waitForThread(active.execution.threadId), catch: (error) => error });
      yield* Effect.tryPromise({ try: () => Promise.resolve(active.terminalRelease), catch: (error) => error });
      yield* Effect.tryPromise({ try: () => Promise.resolve(active.ending), catch: (error) => error });
    });
  }

  private waitForStoppingWorker(active: WorkerOwnedTurn): Promise<void> {
    return this.resources.run(this.effectRunner, this.resources.waitForStop(
      this.drainStoppingWorker(active), PROVIDER_STOP_SETTLE_TIMEOUT_MS,
    ).pipe(Effect.match({ onSuccess: (timedOut) => {
      if (timedOut) logger.warn("Worker-owned shutdown drain did not settle", {
        threadId: active.execution.threadId, timeoutMs: PROVIDER_STOP_SETTLE_TIMEOUT_MS,
      });
    }, onFailure: (error) => {
      logger.error("Worker-owned terminal release failed", { threadId: active.execution.threadId,
        error: error instanceof Error ? error.message : String(error) });
    } })));
  }

  /**
   * Classify provider exits from now on as caused by Mcode closing, and admit no further turn. Shutdown calls this
   * when it begins, because providers can exit while transport drains and servers close, well before `stopAll`.
   */
  beginShutdown(): void {
    this.shuttingDown = true;
    this.admissionClosed = true;
  }

  /** Stop all active agent sessions (for graceful shutdown). */
  async stopAll(): Promise<void> {
    this.shuttingDown = true;
    const ids = [...this.activeSessionIds];
    await Promise.all(
      ids.map((threadId) => diag.run(
        "agent.stop",
        { th: threadId },
        () => this.stopForShutdown(threadId),
        () => ({ by: "shutdown", provider: this.activeProviderId(threadId) }),
      )),
    );
    this.activeSessionIds.clear();
    for (const [threadId, token] of this.activeMutationReservations) {
      this.mutationReservations.release(threadId, token);
    }
    this.activeMutationReservations.clear();
  }

  private stopForShutdown(threadId: string): Promise<void> {
    return this.resources.run(this.effectRunner, Effect.gen({ self: this }, function* () {
      const active = this.lifecycles.worker(threadId);
      yield* Effect.tryPromise({ try: () => Promise.resolve(this.featureEffects.stopDescendants(threadId)), catch: (error) => error });
      if (active?.terminalCommitted) {
        yield* Effect.tryPromise({ try: () => this.waitForStoppingWorker(active), catch: (error) => error });
        return;
      }
      const sessionId = `mcode-${threadId}`;
      const providerId = this.activeProviderId(threadId);
      if (!providerId) return;
      yield* this.waitForProviderStop(this.nativeProviders.resolve(providerId).stopSession(sessionId).pipe(Effect.mapError((error: { readonly cause: unknown }) => error.cause), Effect.ignore));
      if (active) {
        yield* Effect.tryPromise({ try: () => this.waitForStoppingWorker(active), catch: (error) => error });
        diag.emit("agent.stopped", { th: threadId }, () => ({
          execution: active.execution.executionId,
          turn: active.execution.turnId,
          phase: this.turnRuntime.snapshot(threadId)?.phase ?? "idle",
          terminal: active.terminalCommitted,
        }));
      }
    }));
  }
}

function isAcceptedWorkerResult(result: ExecutionWorkerResult): result is Extract<ExecutionWorkerResult, { kind: "committed" | "accepted" }> {
  return result.kind === "committed" || result.kind === "accepted";
}

function hasClaudeCanonicalDelivery(provider: Pick<NativeAgentProvider, "id">): provider is Pick<NativeAgentProvider, "id"> & Pick<NativeClaudeProviderBoundary, "setCanonicalTurnDeliveryFailureHandler"> {
  return provider.id === "claude" && "setCanonicalTurnDeliveryFailureHandler" in provider
    && typeof provider.setCanonicalTurnDeliveryFailureHandler === "function";
}

/** A plain thrown error carries no classification, so it is fatal. */
function dispatchFailure(error: unknown): TurnFailure {
  return error instanceof ProviderTurnError ? error.failure : { kind: "fatal" };
}

/** The cause a provider terminal event records, enriched once where the execution accepts it. */
function observeWorkerRetries(active: WorkerOwnedTurn, event: AgentEvent | null): void {
  if (event?.type === "apiRetry") active.lastRetries = observedProviderRetries(event) ?? active.lastRetries;
}

function workerProviderEnding(
  active: WorkerOwnedTurn,
  outcome: TurnOutcome,
  event: AgentEvent,
  interruption: TurnEndingCause,
): TurnEndingCause | undefined {
  if (event.type === "error") {
    return providerFailureTerminal(persistTurnFailure({ failure: event.failure, provider: active.prepared.providerId,
      message: event.error, acceptedAt: Date.now(), ...(active.lastRetries ? { lastRetries: active.lastRetries } : {}) })).ending;
  }
  // A user stop fences provider delivery first, so a provider-reported interruption has no user cause.
  return event.type === "ended" && outcome === "interrupted" ? interruption : undefined;
}

function unsentTerminalFields(terminal: UnsentWorkerTerminal, providerId: string): Pick<DataOnlyParentTurnFinishInput, "error" | "ending"> {
  if (terminal.outcome === "cancelled") return { ending: { stop: terminal.stop } };
  const error = "Provider turn failed before dispatch";
  return { error, ending: { failure: persistTurnFailure({ failure: { kind: "fatal" }, provider: providerId,
    message: error, acceptedAt: Date.now() }) } };
}

function workerTerminalOutcome(event: AgentEvent): TurnOutcome | null {
  if (event.type === "turnComplete") return "completed";
  if (event.type === "error") return providerFailureOutcome(event.failure);
  if (event.type !== "ended" || event.outcome === undefined) return null;
  return event.outcome === "cancelled" ? "interrupted" : event.outcome;
}

/** Keeps child events and Codex collaboration observations out of parent terminal detection. */
export function writerOwnedProviderExtension(extension: ProviderRuntimeEvent["extension"]): boolean {
  return isChildRoutedRuntimeEvent(extension) || Boolean(extension?.kind === "codex-collaboration" && extension.collaboration);
}

function matchesWorkerEvent(event: AgentEvent, batch: WorkerOwnedProviderEventBatch): boolean {
  return event.threadId === batch.threadId && event.turnExecutionId === batch.executionId;
}

function isRetiredWorkerDelivery(error: Error): boolean {
  return error.message === "Canonical event execution is no longer admitted"
    || error.message === "Provider batch belongs to a retired execution attempt"
    || error.message === "Prepared provider event lost its execution owner";
}

function isCopilotBoundary(provider: NativeAgentProvider<{ readonly _tag: string }>): provider is NativeCopilotProviderBoundary {
  return provider.id === "copilot" && "setCanonicalTurnDeliveryFailureHandler" in provider && typeof provider.setCanonicalTurnDeliveryFailureHandler === "function";
}
