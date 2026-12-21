import { diag } from "@mcode/shared/diagnostics";
import { SUBAGENT_REPORTING } from "@mcode/contracts/providers/interfaces";
/**
 * @internal
 * Cursor CLI provider via long-lived `cursor-agent acp` (Agent Client Protocol).
 *
 * One subprocess per Mcode thread keeps JSON-RPC on stdio stable across turns.
 * Cursor recovers persisted sessions only through advertised ACP capabilities.
 */

import * as NodeEvents from "node:events";
import { Cause, Effect, Exit, Fiber, Option, Scope } from "effect";
import type { BoundaryRunner } from "@mcode/shared/effect";
import { logger } from "@mcode/shared";
import type { McpServer } from "@agentclientprotocol/sdk";
import type { ProviderIdentity } from "@mcode/agent-model";

import {
  providerBrowserPermissionCapability,
  type ProviderHostPorts,
  type ProviderMcodeAttachment,
} from "../../host-ports.js";
import type { CursorProviderPorts } from "../../factory-types.js";
import { SessionRuntime } from "../session-runtime.js";
import type { ProtocolAdapter, SpawnArgs, SpawnResult } from "../session-runtime.js";
import { AgentEventType } from "@mcode/contracts/events/agent-event";
import { CURSOR_STATIC_MODEL_FALLBACK } from "@mcode/contracts/providers/cursor-static-fallback";
import { getCatalogEntry } from "@mcode/contracts/providers/catalog";
import { providerRuntimeEvent } from "@mcode/contracts/events/provider-runtime-event";
import type { AgentEvent } from "@mcode/contracts/events/agent-event";
import type { TurnRequest, ProviderTurnDiffUpdate } from "@mcode/contracts/providers/interfaces";
import type { NativeAgentProvider, NativeProviderEvents, NativeSessionEvictable } from "../../native-provider.js";
import { ProviderOperationFailed } from "../../provider-errors.js";
import type { ApprovalResponse, ApprovalRespondResult, ApprovalRequestEnvelope } from "@mcode/contracts/models/approval";
import type { ProviderModelInfo } from "@mcode/contracts/providers/models";
import type { Settings } from "@mcode/contracts/models/settings";
import { fetchCursorCliModels } from "./models/cursor-cli-models.js";
import { buildMcodeInstructionSections, NO_MCODE_TOOLKITS, renderMcodeInstructionSections } from "@mcode/thread-orchestration";
import { AcpSessionRuntime, SessionRecoveryFailedError } from "../protocols/acp/acp-session-runtime.js";
import { CursorAcpClientBridge } from "./acp/cursor-acp-client-bridge.js";
import { createCursorAcpTurnState } from "./acp/cursor-acp-event-mapper.js";
import { CursorNativeTurnDiff } from "./acp/cursor-native-turn-diff.js";
import { cursorAcpProcessIdentity } from "./acp/cursor-acp-process-identity.js";
import { classifyCursorFailure } from "./acp/cursor-failure-classifier.js";
import { cursorSessionRecoveryErrorMessage } from "./acp/cursor-session-recovery-error.js";
import { CursorAcpProcessSpawner } from "./runtime/cursor-acp-process-spawner.js";
import { CursorTurnExecutor } from "./runtime/cursor-turn-executor.js";
import { createCliStatusRunner, readCliStatusVersion, resolveCliStatusBinary } from "../status/cli-status-runner.js";
import { describeCursorAuth } from "../status/provider-auth-checks.js";
import type {
  CursorAcpSessionEntry,
  CursorBrowserContext,
  CursorBrowserLeaseGrant,
  CursorBrowserLeaseHandle,
  CursorSessionState,
} from "./cursor-session-state.js";
import {
  CanonicalLiveEventPublisher as CursorCanonicalEventPublisher,
  type CanonicalLiveEventRouting as CursorCanonicalEventRouting,
} from "../canonical-live-event-publisher.js";

export { cursorSupportsHttpMcp } from "./acp/cursor-acp-capabilities.js";
export { appendCursorMcodeInstructions } from "./runtime/cursor-turn-executor.js";

/** Builds the one ACP HTTP MCP descriptor that exposes every Mcode toolkit; empty when no server attached. */
export function buildCursorMcodeMcpServers(mcode: ProviderMcodeAttachment | null): McpServer[] {
  return mcode
    ? [{
        type: "http",
        name: mcode.serverName,
        url: mcode.url,
        headers: [{ name: "Authorization", value: `Bearer ${mcode.token}` }],
      }]
    : [];
}

type BrowserAutomationSessionLeaseGrant = CursorBrowserLeaseGrant;
type BrowserAutomationSessionLeaseStage = CursorBrowserLeaseHandle;

type CursorTurnContext = {
  req: TurnRequest<"cursor">;
  sessionId: string;
  threadId: string;
  routing: CursorCanonicalEventRouting;
  resume: boolean;
  browserContext: CursorBrowserContext;
  browserPermissionCapability: ReturnType<typeof providerBrowserPermissionCapability>;
};

/** Bound on a follow-up send's wait for a user-stop drain before it respawns instead. */
const STOP_DRAIN_REUSE_TIMEOUT_MS = 3_000;

const CURSOR_SUPPORTED_CAPABILITIES = [
  "build",
  "plan",
  "permissions",
  "session-eviction",
  "browser-access",
  "thread-control",
  "session-resume",
] as const;

function cursorCliProbeBinaries(settings: Settings): string[] {
  const configured = settings.provider.cli.cursor?.trim();
  return configured ? [configured] : [getCatalogEntry("cursor").cliBinary, "agent"];
}

/** Carries one-time guidance state only across a successful stored-session reload. */
export function carryCursorMcodeSentState(
  logicalSessionReloaded: boolean,
  sent: boolean,
): boolean {
  return logicalSessionReloaded && sent;
}

/** Cursor native adapter with one private ACP subprocess per session. */
export class CursorProvider
  implements NativeAgentProvider<ProviderOperationFailed>, NativeSessionEvictable<ProviderOperationFailed>, ProtocolAdapter<CursorSessionState>
{
  private readonly notifications = new NodeEvents.EventEmitter();

  /** Register immediately; each handle removes only its own callback. */
  on<Event extends keyof NativeProviderEvents>(event: Event, handler: (payload: NativeProviderEvents[Event]) => void): () => void {
    const callback = (payload: NativeProviderEvents[Event]) => handler(payload);
    this.notifications.on(event, callback);
    return () => { this.notifications.off(event, callback); };
  }

  private emit(event: string, payload: unknown): boolean {
    return this.notifications.emit(event, payload);
  }

  readonly id = "cursor" as const;
  readonly subagentReporting = SUBAGENT_REPORTING.cursor;
  readonly descriptor = Object.freeze({
    id: "cursor" as const,
    capabilities: [
      ...CURSOR_SUPPORTED_CAPABILITIES.map((name) => ({ name, support: "supported" as const })),
      { name: "provider-continuation" as const, support: "unsupported" as const },
      { name: "child-cancellation" as const, support: "unsupported" as const },
      { name: "turn-steer" as const, support: "unsupported" as const },
    ],
  });
  readonly supportsCompletion = false;
  readonly maxInputCharactersPerTurn = 4_000;

  /** Owns the session pool, idle eviction, and server-managed process cleanup. */
  private readonly runtime: SessionRuntime<CursorSessionState>;
  private readonly effectRunner: BoundaryRunner<never>;
  private readonly effectScope: Scope.Closeable;
  private readonly turnScope: Scope.Closeable;
  private readonly sessionScopes = new Map<string, Scope.Closeable>();
  private sdkSessionIds = new Map<string, string>();
  /** Binds each ACP prompt state to its immutable Mcode routing. */
  private readonly turnRoutingByState = new WeakMap<object, CursorCanonicalEventRouting>();
  private readonly nativeDiffByTurnState = new WeakMap<object, { diff: CursorNativeTurnDiff; revision: number }>();
  private readonly turnDiffListeners = new Set<(event: ProviderTurnDiffUpdate) => void>();
  /** Binds a request that is still opening to its Mcode routing for stop teardown. */
  private readonly pendingTurnRoutings = new Map<string, CursorCanonicalEventRouting>();
  /** Serializes canonical sink delivery for each Cursor execution. */
  private readonly canonicalEventPublisher: CursorCanonicalEventPublisher;
  /**
   * Session IDs for which a stop was requested before the session was created.
   * Checked after session creation; if found the session is torn down immediately.
   */
  private pendingStops = new Set<string>();
  private readonly pendingStopExpiries = new Map<string, () => void>();
  /** ACP runtimes still opening before SessionRuntime can own their state. */
  private pendingAcpRuntimes = new Map<string, AcpSessionRuntime>();
  /**
   * Mcode session ids the runtime currently holds. The runtime owns the pool
   * but exposes only `get(id)`, so the provider mirrors the live id set to be
   * able to iterate sessions (e.g. sticky-instruction invalidation). Populated
   * in `spawn`, pruned in `close`.
   */
  private liveSessionIds = new Set<string>();
  /** Browser lease staged only until a fresh normal ACP session opens. */
  private pendingBrowserLeases = new Map<string, BrowserAutomationSessionLeaseStage>();
  /** Non-secret provider state needed while a staged lease is being opened. */
  private pendingBrowserContext = new Map<string, CursorBrowserContext>();
  /** Refreshed browser grant carried across a provider restart. */
  private pendingBrowserGrants = new Map<string, BrowserAutomationSessionLeaseGrant>();
  /** Context captured with a refreshed grant so a changed request cannot reuse it. */
  private pendingBrowserGrantContext = new Map<string, CursorBrowserContext>();
  private readonly settingsService: CursorProviderPorts["settings"];
  private readonly skillService: CursorProviderPorts["skills"];
  private readonly envService: { getEnv(): Record<string, string> };
  private readonly browserAutomationLease: ProviderHostPorts["browser"];
  private acpClientBridge?: CursorAcpClientBridge;
  private processSpawner?: CursorAcpProcessSpawner;
  private turnExecutor?: CursorTurnExecutor;

  constructor(
    private readonly host: ProviderHostPorts,
    private readonly cursorPorts: CursorProviderPorts,
    idleSessionTtlMs: number,
    private readonly stopDrainReuseTimeoutMs: number = STOP_DRAIN_REUSE_TIMEOUT_MS,
  ) {
    this.effectRunner = host.effect.acpLifecycle?.runner ?? host.effect.runner;
    this.effectScope = host.effect.acpLifecycle
      ? Scope.forkUnsafe(host.effect.acpLifecycle.scope)
      : Scope.makeUnsafe();
    // Retries can replace a session, so their turn owner must outlive that session.
    this.turnScope = Scope.forkUnsafe(this.effectScope);
    this.effectRunner.start(Scope.addFinalizer(this.effectScope, Effect.sync(() => {
      this.notifications.removeAllListeners();
      this.turnDiffListeners.clear();
    })));
    this.canonicalEventPublisher = new CursorCanonicalEventPublisher("unbounded", "cursor", host.events, undefined, "execution", (delivery) => new Promise<void>((resolve, reject) => {
      // Admission already succeeded; cancellation must not abandon its durable receipt.
      this.effectRunner.start(Effect.tryPromise({ try: delivery, catch: (error) => error }).pipe(
        Effect.match({ onSuccess: resolve, onFailure: reject }), Effect.uninterruptible,
      ));
    }));
    this.settingsService = cursorPorts.settings;
    this.skillService = cursorPorts.skills;
    this.envService = { getEnv: () => ({ ...host.environment.snapshot() }) };
    this.browserAutomationLease = host.browser;
    this.runtime = new SessionRuntime<CursorSessionState>(this, {
      effect: { runner: host.effect.acpLifecycle?.runner ?? host.effect.runner },
      providerId: this.id, occupancy: host.occupancy,
      jobObject: { isWindowsJob: false, assign: () => false, setDescription: () => undefined },
      processes: host.processes,
      envService: { getEnv: () => ({ ...this.host.environment.snapshot() }) },
      idleTtlMs: idleSessionTtlMs,
    });
    this.getAcpClientBridge();
    this.getProcessSpawner();
    this.getTurnExecutor();
    host.effect.acpLifecycle?.own(() => this.effectRunner.run(Effect.exit(this.shutdown())).then((exit) => {
      if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
    }));
  }

  private getAcpClientBridge(): CursorAcpClientBridge {
    if (!this.acpClientBridge) {
      this.acpClientBridge = new CursorAcpClientBridge({
        effect: { runner: this.effectRunner, sessionScope: (sessionId) => this.sessionScope(sessionId) },
        settings: this.settingsService,
        publishEvent: (entry, event) => this.publishCursorEvent(
          this.turnRoutingForEntry(entry),
          event,
          this.acpSessionIdentities(entry),
        ),
        publishNativeTurnDiff: (entry, diffs) => this.publishNativeTurnDiff(entry, diffs),
        emitApprovalRequest: (request) => {
          try {
            this.emit("approval_request", request);
          } catch {
            // Event subscribers must not prevent ACP from receiving its decision.
          }
        },
        emitApprovalResolved: (payload) => {
          try {
            this.emit("approval_resolved", payload);
          } catch {
            // Permission completion must not depend on a renderer subscriber.
          }
        },
        emitPlanCaptured: (args, entry) => {
          const routing = this.turnRoutingForEntry(entry);
          if (routing) this.canonicalEventPublisher.capturePlan(routing, { markdown: args.markdown, source: args.source });
          this.emit("plan_captured", args);
        },
      });
    }
    return this.acpClientBridge;
  }

  private getProcessSpawner(): CursorAcpProcessSpawner {
    if (!this.processSpawner) {
      this.processSpawner = new CursorAcpProcessSpawner({
        waitForOutputCapacity: (threadId, signal) => this.canonicalEventPublisher.waitForCapacity(threadId, signal),
        host: this.host,
        getEnvironment: () => this.envService.getEnv(),
        getSettings: () => this.settingsService.get(),
        getBrowserContext: (sessionId) => this.pendingBrowserContext.get(sessionId),
        sessionScope: (sessionId) => this.sessionScope(sessionId),
        registerOpening: (sessionId, runtime) => {
          (this.pendingAcpRuntimes ??= new Map()).set(sessionId, runtime);
        },
        clearOpening: (sessionId, runtime) => {
          if (this.pendingAcpRuntimes.get(sessionId) === runtime) this.pendingAcpRuntimes.delete(sessionId);
        },
        onChildExit: (sessionId, child) => {
          const pooled = this.runtime.get(sessionId);
          if (pooled?.child !== child) return;
          this.getAcpClientBridge().cancelPendingForSession(sessionId);
          void this.runtime.stop(sessionId);
        },
        bridge: this.getAcpClientBridge(),
      });
    }
    return this.processSpawner;
  }

  private getTurnExecutor(): CursorTurnExecutor {
    if (!this.turnExecutor) {
      this.turnExecutor = new CursorTurnExecutor({
        settings: this.settingsService,
        skills: this.skillService,
        publishEvent: (entry, event) => this.publishCursorEvent(
          this.turnRoutingForEntry(entry),
          event,
          this.acpSessionIdentities(entry),
        ),
        bindTurnRouting: (entry, routing) => {
          if (entry.activeTurnState) {
            this.turnRoutingByState.set(entry.activeTurnState, routing);
          }
        },
        openLogicalSession: (entry, resume) => this.openLogicalSession(entry, resume),
        applyModel: (entry, model) => this.applyModel(entry, model),
        replaceAfterTransientFailure: (entry) => this.replaceCursorSessionAfterTransientFailure(entry),
      });
    }
    return this.turnExecutor;
  }

  /** Reports sign-in from `cursor-agent status`, trying the same binaries sessions spawn. */
  describeStatus() {
    return Effect.gen({ self: this }, function* () {
      const run = createCliStatusRunner({ runProcess: this.host.processes.run, platform: this.host.runtime.platform, env: this.host.environment.snapshot() });
      const settings = yield* Effect.try({ try: () => this.cursorPorts.settings.get(), catch: (cause) => this.failure("describeStatus", cause) });
      const binaries = cursorCliProbeBinaries(settings);
      const facts = yield* this.io("describeStatus", () => describeCursorAuth(run, binaries));
      for (const binary of binaries) {
        const resolvedPath = yield* this.io("describeStatus", () => resolveCliStatusBinary(binary, this.host.environment.snapshot()));
        if (!resolvedPath) continue;
        return { ...facts, cli: {
          installed: yield* this.io("describeStatus", () => readCliStatusVersion(run, resolvedPath)),
          managedBy: "user" as const, resolvedPath, npmPackage: null,
        } };
      }
      return facts;
    });
  }

  /** Lists models by running `cursor-agent models` (falls back when discovery fails). */
  listModels(): Effect.Effect<ProviderModelInfo[], ProviderOperationFailed> {
    return Effect.gen({ self: this }, function* () {
      const settings = yield* Effect.try({ try: () => this.cursorPorts.settings.get(), catch: (cause) => this.failure("listModels", cause) });
      for (const cliPath of cursorCliProbeBinaries(settings)) {
        const discovered = yield* this.io("listModels", () => fetchCursorCliModels(cliPath, this.host.runtime.platform));
        if (discovered?.length) return discovered;
      }
      logger.info("Cursor listModels: using static fallback (CLI discovery unavailable)");
      return [...CURSOR_STATIC_MODEL_FALLBACK];
    });
  }

  private failure(operation: string, cause: unknown): ProviderOperationFailed {
    return new ProviderOperationFailed({ provider: this.id, operation, cause });
  }

  private io<A>(operation: string, work: (signal: AbortSignal) => Promise<A>): Effect.Effect<A, ProviderOperationFailed> {
    return Effect.tryPromise({ try: work, catch: (cause) => this.failure(operation, cause) });
  }

  private readonly turnTasks = new Set<Promise<void>>();

  /** Queues an ACP `session/prompt` on the session subprocess (serialized per thread). */
  sendTurn(req: TurnRequest<"cursor">): Effect.Effect<void, ProviderOperationFailed> {
    return Effect.gen({ self: this }, function* () {
      const fiber = yield* Effect.forkIn(this.dispatchTurnRequest(req), this.turnScope, { startImmediately: true });
      const exit = yield* Fiber.await(fiber).pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber)));
      if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) return;
      return yield* exit;
    });
  }

  private dispatchTurnRequest(req: TurnRequest<"cursor">): Effect.Effect<void, ProviderOperationFailed> {
    return Effect.gen({ self: this }, function* () {
      const context = yield* Effect.try({ try: () => this.prepareTurnContext(req), catch: (cause) => this.failure("sendTurn", cause) });
      const { sessionId } = context;
      let finish!: () => void;
      const done = new Promise<void>((resolve) => { finish = resolve; });
      this.turnTasks.add(done);
      yield* Effect.gen({ self: this }, function* () {
        this.releaseMismatchedPendingBrowserGrant(context);
        const existing = yield* this.io("sendTurn", () => this.replaceCompletedSessionForFreshRequest(context));
        const browserStage = yield* this.io("sendTurn", () => this.prepareBrowserLeaseForTurn(context, existing));
        const entry = yield* this.io("sendTurn", (signal) => this.acquireTurnSession(context, browserStage, signal));
        if (!entry) return;
        if (entry === existing && context.resume) this.traceSessionOperation("reuse", entry);
        this.clearBrowserStageAfterAcquire(sessionId, browserStage, entry, existing);
        if (yield* this.io("sendTurn", () => this.consumePendingStop(context))) return;
        const readyEntry = yield* this.io("sendTurn", () => this.resolveStopDrain(context, entry));
        if (!readyEntry) return;
        this.runtime.recordUsage(sessionId);
        readyEntry.lastUsedAt = Date.now();
        const previous = readyEntry.turnChain;
        readyEntry.turnChain = done;
        yield* Effect.promise(() => previous);
        yield* this.getTurnExecutor().run(readyEntry, {
          message: req.message, model: req.model, resume: context.resume,
          attachments: req.attachments, mentions: req.mentions, turnId: req.turnId,
          turnExecutionId: req.turnExecutionId, deliveryAttempt: context.routing.deliveryAttempt,
        });
        yield* this.io("sendTurn", () => this.canonicalEventPublisher.waitForExecution(context.routing));
      }).pipe(
        Effect.onInterrupt(() => Effect.promise(async () => {
          this.pendingStops.add(sessionId);
          this.getAcpClientBridge().cancelPendingForSession(sessionId);
          await this.closeSessionScope(sessionId);
          await this.runtime.stop(sessionId);
          this.discardStagedBrowserLease(sessionId);
          this.releaseBrowserLeases(this.pendingBrowserGrants.get(sessionId));
          this.pendingBrowserGrants.delete(sessionId);
          this.pendingBrowserGrantContext.delete(sessionId);
          await this.canonicalEventPublisher.waitForExecution(context.routing);
        })),
        Effect.ensuring(Effect.sync(() => {
          this.finishPendingTurnRouting(sessionId, req.turnExecutionId);
          this.turnTasks.delete(done);
          finish();
        })),
      );
    });
  }


  private prepareTurnContext(req: TurnRequest<"cursor">): CursorTurnContext {
    void req.reasoningLevel;
    const resume = req.resumeFrom !== undefined;
    if (req.resumeFrom !== undefined) {
      this.sdkSessionIds.set(req.sessionId, req.resumeFrom);
    }

    const threadId = req.sessionId.startsWith("mcode-") ? req.sessionId.slice(6) : req.sessionId;
    const browserPermissionCapability = providerBrowserPermissionCapability(
      req.permissionMode,
      req.interactionMode,
    );
    const browserContext: CursorBrowserContext = {
      workspaceId: req.workspaceId,
      browserPermissionCapability,
    };
    const routing: CursorCanonicalEventRouting = {
      threadId: req.threadId,
      turnId: req.turnId,
      executionId: req.turnExecutionId,
      deliveryAttempt: req.deliveryAttempt ?? 1,
    };
    this.pendingTurnRoutings.set(req.sessionId, routing);
    this.getAcpClientBridge().setPlanQuestionMode(threadId, req.interactionMode === "plan");
    return {
      req,
      sessionId: req.sessionId,
      threadId,
      routing,
      resume,
      browserContext,
      browserPermissionCapability,
    };
  }

  private turnRoutingForEntry(entry: CursorAcpSessionEntry): CursorCanonicalEventRouting | undefined {
    if (entry.activeTurnState) {
      const activeRouting = this.turnRoutingByState.get(entry.activeTurnState);
      if (activeRouting) return activeRouting;
    }
    return this.pendingTurnRoutings.get(entry.mcodeSessionId);
  }

  private acpSessionIdentities(entry: CursorAcpSessionEntry): readonly ProviderIdentity[] {
    if (!entry.acpSessionId) return [];
    return [{
      providerId: this.id,
      scope: "session" as const,
      value: entry.acpSessionId,
      provenance: "native" as const,
    }];
  }

  private publishCursorEvent(
    routing: CursorCanonicalEventRouting | undefined,
    event: AgentEvent,
    sourceIdentities: readonly ProviderIdentity[] = [],
  ): void {
    if (!routing) {
      logger.warn("Cursor event had no active turn routing", { type: event.type, threadId: event.threadId });
      return;
    }
    if (event.type === "turnComplete" || event.type === "ended" || event.type === "error") this.acpClientBridge?.cancelPendingForSession(`mcode-${routing.threadId}`, "turn_ended");
    this.canonicalEventPublisher.publish(routing, providerRuntimeEvent(event), sourceIdentities);
  }

  /** Subscribe to full Cursor ACP before-and-after evidence for the active Mcode turn. */
  onTurnDiff(handler: (event: ProviderTurnDiffUpdate) => void): () => void {
    const callback = (event: ProviderTurnDiffUpdate) => handler(event);
    this.turnDiffListeners.add(callback);
    return () => { this.turnDiffListeners.delete(callback); };
  }

  private publishNativeTurnDiff(entry: CursorAcpSessionEntry, update: import("@agentclientprotocol/sdk").SessionNotification["update"]): void {
    const routing = this.turnRoutingForEntry(entry);
    const state = entry.activeTurnState;
    if (!routing || !state) return;
    const current = this.nativeDiffByTurnState.get(state) ?? { diff: new CursorNativeTurnDiff(), revision: 0 };
    this.nativeDiffByTurnState.set(state, current);
    const result = current.diff.observe(entry.cwd, update);
    if (result === null) return;
    const identity = {
      turnId: routing.turnId,
      turnExecutionId: routing.executionId,
      deliveryAttempt: routing.deliveryAttempt,
      revision: ++current.revision,
    };
    const event: ProviderTurnDiffUpdate = result.state === "snapshot"
      ? { ...identity, ...result, nativeFidelity: "agent" }
      : { ...identity, ...result };
    for (const listener of this.turnDiffListeners) listener(event);
  }

  private releaseMismatchedPendingBrowserGrant(context: CursorTurnContext): void {
    const grant = this.pendingBrowserGrants.get(context.sessionId);
    if (!grant) return;
    const grantContext = this.pendingBrowserGrantContext.get(context.sessionId);
    if (grantContext && this.sameBrowserContext(grantContext, context.browserContext)) return;

    this.releaseBrowserLeases(grant);
    this.pendingBrowserGrants.delete(context.sessionId);
    this.pendingBrowserGrantContext.delete(context.sessionId);
  }

  private async replaceCompletedSessionForFreshRequest(
    context: CursorTurnContext,
  ): Promise<CursorSessionState | undefined> {
    const entry = this.runtime.get(context.sessionId);
    if (!entry) return undefined;
    if (entry.activeTurnState !== null) return entry;
    // A session that started without the mcode server never gets it back by being reused, so the
    // next turn respawns it (resuming the same ACP session) and tries the attach again.
    if (context.resume && !entry.mcodeDegraded) return entry;

    await this.runtime.stop(context.sessionId);
    return undefined;
  }

  private traceSessionOperation(
    operation: "reuse",
    entry: CursorSessionState,
  ): void {
    diag.emit("cursor.session", { th: entry.threadId }, () => ({ operation }));
  }

  private async prepareBrowserLeaseForTurn(
    context: CursorTurnContext,
    existing: CursorSessionState | undefined,
  ): Promise<BrowserAutomationSessionLeaseStage | undefined> {
    let browserStage = await this.reconcileExistingBrowserLease(context, existing);
    if (!this.runtime.get(context.sessionId)) {
      browserStage = this.stageBrowserLeaseForMissingSession(context);
    }
    return browserStage;
  }

  private async reconcileExistingBrowserLease(
    context: CursorTurnContext,
    existing: CursorSessionState | undefined,
  ): Promise<BrowserAutomationSessionLeaseStage | undefined> {
    if (!existing) return undefined;

    const browserContextChanged = this.browserContextChanged(existing, context.browserContext);
    const browserExpired = this.browserCredentialExpired(existing);
    const acquireWillReplace = this.isStale(existing, {
      cwd: context.req.cwd,
      permissionMode: context.req.permissionMode,
    });
    if (!browserContextChanged && !browserExpired && !acquireWillReplace) return undefined;

    this.refreshExpiredBrowserGrant(context, existing, browserContextChanged, browserExpired);
    const browserStage = this.stageBrowserLeaseForReplacement(context, acquireWillReplace);
    await this.runtime.stop(context.sessionId);
    return browserStage;
  }

  private browserContextChanged(
    entry: CursorSessionState,
    browserContext: CursorBrowserContext,
  ): boolean {
    return entry.workspaceId !== browserContext.workspaceId ||
      entry.browserPermissionCapability !== browserContext.browserPermissionCapability;
  }

  private browserCredentialExpired(entry: CursorSessionState): boolean {
    const credential = entry.browserCredential;
    return credential !== undefined && credential.expiresAt <= Date.now();
  }

  private refreshExpiredBrowserGrant(
    context: CursorTurnContext,
    entry: CursorSessionState,
    browserContextChanged: boolean,
    browserExpired: boolean,
  ): void {
    if (browserContextChanged) return;
    if (!browserExpired) return;
    const credential = entry.browserCredential;
    if (!credential) return;

    const refreshed = this.browserAutomationLease.refresh(credential.leaseId);
    if (!refreshed.ok) return;

    this.pendingBrowserGrants.set(context.sessionId, refreshed.grant);
    this.pendingBrowserGrantContext.set(context.sessionId, context.browserContext);
    entry.browserCredential = undefined;
  }

  private stageBrowserLeaseForReplacement(
    context: CursorTurnContext,
    acquireWillReplace: boolean,
  ): BrowserAutomationSessionLeaseStage | undefined {
    if (!acquireWillReplace) return undefined;
    if (this.pendingBrowserGrants.has(context.sessionId)) return undefined;
    return this.stageBrowserLease(context);
  }

  private stageBrowserLeaseForMissingSession(
    context: CursorTurnContext,
  ): BrowserAutomationSessionLeaseStage | undefined {
    if (this.pendingBrowserGrants.has(context.sessionId)) {
      this.discardStagedBrowserLease(context.sessionId);
      return undefined;
    }
    return this.stageBrowserLease(context);
  }

  private stageBrowserLease(
    context: CursorTurnContext,
  ): BrowserAutomationSessionLeaseStage | undefined {
    const existingStage = this.pendingBrowserLeases.get(context.sessionId);
    if (existingStage && !this.hasMatchingStagedBrowserContext(context)) {
      this.discardStagedBrowserLease(context.sessionId);
    }

    const retainedStage = this.pendingBrowserLeases.get(context.sessionId);
    if (retainedStage) return retainedStage;
    if (!this.browserAutomationLease.isConfigured()) {
      this.pendingBrowserContext.set(context.sessionId, context.browserContext);
      return undefined;
    }

    const browserStage = this.browserAutomationLease.stage({
      providerId: this.id,
      providerSessionId: context.req.resumeFrom ?? context.sessionId,
      mcodeSessionId: context.sessionId,
      threadId: context.req.threadId,
      workspaceId: context.req.workspaceId,
      permissionCapability: context.browserPermissionCapability,
    });
    this.pendingBrowserLeases.set(context.sessionId, browserStage);
    this.pendingBrowserContext.set(context.sessionId, context.browserContext);
    return browserStage;
  }

  private hasMatchingStagedBrowserContext(context: CursorTurnContext): boolean {
    const stagedContext = this.pendingBrowserContext.get(context.sessionId);
    if (!stagedContext) return false;
    return this.sameBrowserContext(stagedContext, context.browserContext);
  }

  private discardStagedBrowserLease(sessionId: string): void {
    this.releaseBrowserLeases(this.pendingBrowserLeases.get(sessionId));
    this.pendingBrowserLeases.delete(sessionId);
    this.pendingBrowserContext.delete(sessionId);
  }

  private async acquireTurnSession(
    context: CursorTurnContext,
    browserStage: BrowserAutomationSessionLeaseStage | undefined,
    signal?: AbortSignal,
  ): Promise<CursorSessionState | undefined> {
    try {
      return await this.runtime.acquire({
        sessionId: context.sessionId,
        threadId: context.threadId,
        cwd: context.req.cwd,
        permissionMode: context.req.permissionMode,
        resumeFrom: context.resume ? this.sdkSessionIds.get(context.sessionId) : undefined,
        signal,
      });
    } catch (error) {
      await this.handleTurnAcquireFailure(context, browserStage, error);
      return undefined;
    }
  }

  private async handleTurnAcquireFailure(
    context: CursorTurnContext,
    browserStage: BrowserAutomationSessionLeaseStage | undefined,
    error: unknown,
  ): Promise<void> {
    this.releaseBrowserLeases(browserStage);
    this.pendingBrowserLeases.delete(context.sessionId);
    this.pendingBrowserContext.delete(context.sessionId);
    this.releaseBrowserLeases(this.pendingBrowserGrants.get(context.sessionId));
    this.pendingBrowserGrants.delete(context.sessionId);
    this.pendingBrowserGrantContext.delete(context.sessionId);
    const errorMessage = cursorSessionRecoveryErrorMessage(error);
    logger.error("Cursor ACP spawn failed", { sessionId: context.sessionId, error: errorMessage });
    this.publishCursorEvent(context.routing, {
      type: AgentEventType.Error,
      threadId: context.threadId,
      turnExecutionId: context.req.turnExecutionId,
      error: errorMessage,
      failure: classifyCursorFailure(error),
    } satisfies AgentEvent);
    this.publishCursorEvent(context.routing, {
      type: AgentEventType.Ended,
      threadId: context.threadId,
      turnExecutionId: context.req.turnExecutionId,
    } satisfies AgentEvent);
    await this.canonicalEventPublisher.waitForExecution(context.routing);
    this.finishPendingTurnRouting(context.sessionId, context.req.turnExecutionId);
  }

  private clearBrowserStageAfterAcquire(
    sessionId: string,
    browserStage: BrowserAutomationSessionLeaseStage | undefined,
    entry: CursorSessionState,
    existing: CursorSessionState | undefined,
  ): void {
    this.pendingBrowserLeases.delete(sessionId);
    this.pendingBrowserContext.delete(sessionId);
    if (browserStage && entry === existing) this.releaseBrowserLeases(browserStage);
  }

  private async consumePendingStop(context: CursorTurnContext): Promise<boolean> {
    if (!this.pendingStops.delete(context.sessionId)) return false;
    this.clearPendingStop(context.sessionId);

    logger.info("Pending stop consumed, tearing down new Cursor session", {
      sessionId: context.sessionId,
    });
    const stopped = this.runtime.stop(context.sessionId);
    this.publishCursorEvent(context.routing, {
      type: AgentEventType.Ended,
      threadId: context.threadId,
      turnExecutionId: context.req.turnExecutionId,
    } satisfies AgentEvent);
    await Promise.all([
      stopped,
      this.canonicalEventPublisher.waitForExecution(context.routing),
    ]);
    this.finishPendingTurnRouting(context.sessionId, context.req.turnExecutionId);
    return true;
  }

  private sessionScope(sessionId: string): Scope.Closeable {
    let scope = this.sessionScopes.get(sessionId);
    if (!scope) {
      scope = Scope.forkUnsafe(this.effectScope);
      this.sessionScopes.set(sessionId, scope);
    }
    return scope;
  }

  private async closeSessionScope(sessionId: string): Promise<void> {
    this.clearPendingStop(sessionId);
    const scope = this.sessionScopes.get(sessionId);
    if (!scope) return;
    this.sessionScopes.delete(sessionId);
    await this.effectRunner.run(Scope.close(scope, Exit.void));
  }

  private clearPendingStop(sessionId: string): void {
    this.pendingStops.delete(sessionId);
    this.pendingStopExpiries.get(sessionId)?.();
    this.pendingStopExpiries.delete(sessionId);
  }

  /**
   * Wait briefly for an in-flight user-stop cancel to drain before reusing the
   * warm entry. Queueing the prompt behind a turn that is still settling would
   * stall the send, so past the bound the session is discarded and respawned.
   */
  private async resolveStopDrain(
    context: CursorTurnContext,
    entry: CursorSessionState,
  ): Promise<CursorSessionState | undefined> {
    if (entry.pendingUserStopAbort) {
      // Not tied to the session scope: the wait is already bounded, and an
      // interrupt from a concurrent close would reject the send where the
      // timeout path falls through to a fresh spawn.
      const settled = await this.effectRunner.run(
        Effect.promise(() => entry.turnChain.then(() => undefined, () => undefined)).pipe(
          Effect.timeoutOption(this.stopDrainReuseTimeoutMs),
          Effect.map(Option.isSome),
        ),
      );
      if (settled && this.runtime.get(context.sessionId) === entry && !entry.activeTurnState) return entry;
      // The pool entry is already removed even if teardown fails partway, so
      // the send still proceeds to a fresh spawn. Identity check: a concurrent
      // send may have already spawned a replacement under the same sessionId.
      if (!settled && this.runtime.get(context.sessionId) === entry) {
        await this.runtime.stop(context.sessionId).catch((error: unknown) => {
          logger.warn("Cursor draining-session discard failed", {
            sessionId: context.sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    } else if (this.runtime.get(context.sessionId) === entry) {
      return entry;
    }
    // An evicted entry cannot take a prompt; reacquire joins a pending spawn.
    return this.acquireTurnSession(context, undefined);
  }

  private finishPendingTurnRouting(sessionId: string, executionId: string): void {
    if (this.pendingTurnRoutings.get(sessionId)?.executionId !== executionId) return;
    this.pendingTurnRoutings.delete(sessionId);
  }

  /**
   * Cancel the active ACP session. Once the logical ACP session is open, a stop
   * issues a graceful ACP cancel (and flags `pendingUserStopAbort` when a prompt
   * is in flight so the in-progress turn settles as a user stop) — the runtime
   * is not torn down, the warm session stays pooled for the next turn, matching
   * prior behavior. When the entry exists but the ACP session has not opened
   * yet, hand it to `runtime.stop` (interrupt → close → hard kill). Records a
   * pending stop if the session has not spawned at all.
   */
  stopSession(sessionId: string): Effect.Effect<void, ProviderOperationFailed> {
    return Effect.gen({ self: this }, function* () {
      const entry = this.runtime.get(sessionId);
      this.getAcpClientBridge().cancelPendingForSession(sessionId);
      if (entry?.acpSessionId) {
        if (entry.activeTurnState) entry.pendingUserStopAbort = true;
        yield* Effect.promise(() => entry.acpRuntime.cancel().catch(() => {}));
      } else if (entry) {
        yield* this.io("stopSession", () => this.stopUnopenedSession(sessionId, entry));
      } else {
        yield* this.io("stopSession", () => this.stopOpeningOrPendingSession(sessionId));
      }
    });
  }

  private async stopUnopenedSession(
    sessionId: string,
    entry: CursorSessionState,
  ): Promise<void> {
    const routing = this.turnRoutingForEntry(entry);
    const sourceIdentities = this.acpSessionIdentities(entry);
    await this.runtime.stop(sessionId);
    if (!routing) return;
    this.publishCursorEvent(routing, {
      type: AgentEventType.Ended,
      threadId: routing.threadId,
      turnExecutionId: routing.executionId,
    } satisfies AgentEvent, sourceIdentities);
    await this.canonicalEventPublisher.waitForExecution(routing);
  }

  private async stopOpeningOrPendingSession(sessionId: string): Promise<void> {
    this.pendingStops.add(sessionId);
    const openingRuntime = this.pendingAcpRuntimes.get(sessionId);
    if (openingRuntime) {
      await openingRuntime.close();
      return;
    }
    if (this.pendingStopExpiries.has(sessionId)) return;
    // No session exists yet, so the provider owns this wait until admission or close.
    let cancel: (() => void) | undefined;
    cancel = this.effectRunner.start(Effect.withFiber((fiber) => {
      Fiber.runIn(fiber, this.effectScope);
      return Effect.sleep(10_000).pipe(
        Effect.ensuring(Effect.sync(() => {
          if (!cancel || this.pendingStopExpiries.get(sessionId) !== cancel) return;
          this.pendingStops.delete(sessionId);
          this.pendingStopExpiries.delete(sessionId);
        })),
      );
    }));
    this.pendingStopExpiries.set(sessionId, cancel);
  }

  /**
   * Force-discard the pooled session so the next sendTurn spawns fresh. Unlike
   * {@link stopSession} — which keeps a warm ACP session pooled and only issues
   * a graceful cancel — this tears the runtime down (interrupt → close → hard
   * kill), so a stale ACP connection is replaced rather than reused on retry.
   */
  discardSession(sessionId: string): Effect.Effect<void, ProviderOperationFailed> {
    return Effect.suspend(() => this.runtime.get(sessionId) === undefined
      ? Effect.void : this.io("discardSession", () => this.runtime.stop(sessionId)));
  }


  /** Tear down all sessions, cancel pending permissions, and stop the eviction timer. */
  shutdown(): Effect.Effect<void, ProviderOperationFailed> {
    return Effect.gen({ self: this }, function* () {
      this.getAcpClientBridge().cancelAllPending();
      yield* Scope.close(this.turnScope, Exit.void);
      const closingRuntimes: Promise<void>[] = [];
      for (const [sessionId, runtime] of this.pendingAcpRuntimes ?? []) {
        this.pendingStops.add(sessionId);
        closingRuntimes.push(runtime.close());
      }
      for (const sessionId of this.liveSessionIds) {
        this.browserAutomationLease.releaseSession(this.id, sessionId);
      }
      const results = yield* Effect.promise(() => Promise.allSettled([...closingRuntimes, this.runtime.shutdown()]));
      results.push(...yield* Effect.promise(() => Promise.allSettled(this.turnTasks)));
      results.push(...yield* Effect.promise(() => Promise.allSettled([this.canonicalEventPublisher.stopAdmissionAndDrain()])));
      this.sdkSessionIds.clear();
      this.liveSessionIds.clear();
      for (const stage of this.pendingBrowserLeases.values()) {
        this.browserAutomationLease.release(stage.leaseId);
      }
      for (const grant of this.pendingBrowserGrants.values()) {
        this.browserAutomationLease.release(grant.leaseId);
      }
      this.pendingBrowserLeases.clear();
      this.pendingBrowserContext.clear();
      this.pendingBrowserGrants.clear();
      this.pendingBrowserGrantContext.clear();
      yield* Scope.close(this.effectScope, Exit.void);
      this.sessionScopes.clear();
      this.pendingStops.clear();
      this.pendingStopExpiries.clear();
      const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
      if (failures.length > 0) return yield* Effect.fail(this.failure("shutdown", new AggregateError(failures, "Cursor provider shutdown failed")));
      logger.info("CursorProvider shutdown complete");
    }).pipe(Effect.uninterruptible);
  }

  /** Await the native ACP permission response. */
  resolveApproval(requestId: string, response: ApprovalResponse): Effect.Effect<ApprovalRespondResult, ProviderOperationFailed> {
    return this.io("resolveApproval", () => this.getAcpClientBridge().resolveApproval(requestId, response));
  }

  /** Return adapter routing envelopes for the requested thread or every thread. */
  listPendingApprovals(threadId?: string): ApprovalRequestEnvelope[] {
    return this.getAcpClientBridge().listPendingApprovals(threadId);
  }

  /**
   * Invoked once the SkillWatcher debouncer finishes flushing filesystem events so
   * sticky Cursor preambles can pick up regenerated skill inventories.
   */
  onSkillRegistryDebouncedInvalidation(): void {
    for (const id of this.liveSessionIds) {
      const e = this.runtime.get(id);
      if (e) e.stickyHeavyInstructionsSent = false;
    }
  }

  /**
   * Spawns a fresh Cursor ACP session for the runtime: launches the
   * `cursor-agent acp` subprocess (probing CLI candidates), runs the ACP
   * `initialize`/`authenticate` handshake, then opens the logical ACP session
   * (`session/resume` or `session/load` on resume). Returns the
   * child PID in `pids` so the runtime routes cleanup through the server process
   * port. The provider does not manage process trees inline.
   */
  async spawn(args: SpawnArgs): Promise<SpawnResult<CursorSessionState>> {
    const { sessionId, threadId, cwd, permissionMode, resumeFrom } = args;
    const pm: "full" | "default" = permissionMode === "full" ? "full" : "default";
    const settings = this.settingsService.get();
    const browserStage = this.pendingBrowserLeases.get(sessionId);
    const refreshedGrant = this.pendingBrowserGrants.get(sessionId);
    let browserGrant: BrowserAutomationSessionLeaseGrant | null = null;
    let state: CursorAcpSessionEntry | undefined;
    try {
      state = await this.spawnChild(sessionId, threadId, cwd, pm, settings);
      this.bindOpeningTurnState(state);
      this.throwIfPendingStop(sessionId);
      browserGrant = this.resolveBrowserGrantForSpawn(
        sessionId,
        threadId,
        state,
        browserStage,
        refreshedGrant,
      );
      const attached = await this.attachMcode(sessionId, threadId, state);
      browserGrant = this.releaseUnlistedBrowserGrant(browserGrant, attached);

      // The mcode server is optional. Retry on a fresh ACP process without it so
      // a broken MCP connection cannot prevent a Cursor thread from starting.
      const opened = await this.openSessionWithOptionalMcode(
        state,
        resumeFrom !== undefined,
        attached,
        settings,
      );
      state = opened.state;
      state.mcodeLogicalSessionReloaded = opened.reloaded;
      state.mcodeDegraded = state.supportsHttpMcp && opened.mcode === null;
      browserGrant = this.releaseUnlistedBrowserGrant(browserGrant, opened.mcode);
      this.throwIfPendingStop(sessionId);
      this.configureSpawnedSession(state, opened.mcode, browserGrant);
    } catch (error) {
      await this.cleanupSpawnFailure(sessionId, state, browserGrant, browserStage, refreshedGrant);
      await this.clearFailedSpawn(sessionId);
      throw error;
    }
    return this.completeSpawn(sessionId, state);
  }

  /**
   * `sessionId` must be the id the Browser lease was staged under, or the mcode
   * server finds no lease and silently lists no Browser tools. A failed attach
   * drops both toolkits rather than failing a session that can still run.
   */
  private async attachMcode(
    sessionId: string,
    threadId: string,
    state: CursorAcpSessionEntry,
  ): Promise<ProviderMcodeAttachment | null> {
    if (!state.supportsHttpMcp) return null;
    try {
      const mcode = await this.host.mcode.attach({
        providerId: this.id,
        sessionId,
        threadId,
        threadControl: true,
      });
      if (!mcode) {
        logger.warn("Cursor mcode MCP server is unavailable; continuing without Mcode tools", { threadId });
      }
      return mcode;
    } catch (error) {
      logger.warn("Cursor mcode MCP attach failed; continuing without Mcode tools", {
        threadId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /** A Browser grant the server does not list would sit unused until it expires, so release it. */
  private releaseUnlistedBrowserGrant(
    browserGrant: BrowserAutomationSessionLeaseGrant | null,
    mcode: ProviderMcodeAttachment | null,
  ): BrowserAutomationSessionLeaseGrant | null {
    if (!browserGrant || mcode?.toolkits.browser) return browserGrant;
    this.releaseBrowserLeases(browserGrant);
    return null;
  }

  private throwIfPendingStop(sessionId: string): void {
    if (!this.pendingStops.has(sessionId)) return;
    throw new Error("Cursor ACP session stopped during startup");
  }

  private resolveBrowserGrantForSpawn(
    sessionId: string,
    threadId: string,
    state: CursorAcpSessionEntry,
    browserStage: BrowserAutomationSessionLeaseStage | undefined,
    refreshedGrant: BrowserAutomationSessionLeaseGrant | undefined,
  ): BrowserAutomationSessionLeaseGrant | null {
    if (state.browserHttpMcpSupported) {
      return this.resolveSupportedBrowserGrant(sessionId, browserStage, refreshedGrant);
    }

    this.releaseBrowserLeases(browserStage, refreshedGrant);
    this.browserAutomationLease.releaseSession(this.id, sessionId);
    this.pendingBrowserGrants.delete(sessionId);
    this.pendingBrowserGrantContext.delete(sessionId);
    if (browserStage) {
      logger.info("Cursor ACP does not advertise HTTP MCP; browser automation is unavailable", {
        threadId,
      });
    }
    return null;
  }

  private resolveSupportedBrowserGrant(
    sessionId: string,
    browserStage: BrowserAutomationSessionLeaseStage | undefined,
    refreshedGrant: BrowserAutomationSessionLeaseGrant | undefined,
  ): BrowserAutomationSessionLeaseGrant | null {
    if (refreshedGrant) {
      this.pendingBrowserGrants.delete(sessionId);
      this.pendingBrowserGrantContext.delete(sessionId);
      this.releaseBrowserLeases(browserStage);
      return refreshedGrant;
    }
    if (!browserStage) return null;

    const browserGrant = this.browserAutomationLease.issue(browserStage);
    if (!browserGrant) {
      throw new Error("Cursor browser automation lease issuance failed");
    }
    return browserGrant;
  }

  private configureSpawnedSession(
    state: CursorAcpSessionEntry,
    mcode: ProviderMcodeAttachment | null,
    browserGrant: BrowserAutomationSessionLeaseGrant | null,
  ): void {
    state.mcodeRuntimeInstructions = renderMcodeInstructionSections(buildMcodeInstructionSections({
      toolkits: { ...(mcode?.toolkits ?? NO_MCODE_TOOLKITS), browser: Boolean(mcode?.toolkits.browser && browserGrant) },
    }));
    state.mcodeRuntimeInstructionsSent = false;
    if (!browserGrant) return;

    state.browserCredential = {
      credentialId: browserGrant.credentialId,
      expiresAt: browserGrant.expiresAt,
      leaseId: browserGrant.leaseId,
    };
  }

  private bindOpeningTurnState(state: CursorAcpSessionEntry): void {
    state.activeTurnState = createCursorAcpTurnState();
    const routing = this.pendingTurnRoutings.get(state.mcodeSessionId);
    if (routing) this.turnRoutingByState.set(state.activeTurnState, routing);
  }

  private async clearFailedSpawn(sessionId: string): Promise<void> {
    await this.closeSessionScope(sessionId);
    this.pendingAcpRuntimes.delete(sessionId);
    await this.host.mcode.close(sessionId);
  }

  private completeSpawn(
    sessionId: string,
    state: CursorAcpSessionEntry,
  ): SpawnResult<CursorSessionState> {
    this.pendingAcpRuntimes.delete(sessionId);
    this.liveSessionIds.add(sessionId);
    return { state, pids: state.child.pid != null ? [state.child.pid] : [] };
  }

  /** Eviction guard: a turn is in flight while `activeTurnState` is set. */
  isBusy(state: CursorSessionState): boolean {
    return state.activeTurnState != null;
  }

  /**
   * Graceful protocol interrupt: ACP `session/cancel` for the open logical
   * session. Does not kill the child — the runtime's hard kill handles the OS
   * process via the surfaced PID.
   */
  async interrupt(state: CursorSessionState): Promise<void> {
    state.pendingUserStopAbort = false;
    if (state.acpSessionId) {
      await state.acpRuntime.cancel().catch(() => {});
    }
  }

  /**
   * Provider teardown that is not the OS kill: cancel any pending permissions
   * for this session (so orphaned approval cards clear) and drop it from the
   * live-id mirror. The child process is killed by the runtime's hard kill.
   */
  async close(state: CursorSessionState): Promise<void> {
    await this.closeSessionScope(state.mcodeSessionId);
    this.getAcpClientBridge().cancelPendingForSession(state.mcodeSessionId);
    this.liveSessionIds.delete(state.mcodeSessionId);
    if (!this.pendingBrowserGrants.has(state.mcodeSessionId) && !this.pendingBrowserLeases.has(state.mcodeSessionId)) {
      this.browserAutomationLease.releaseSession(this.id, state.mcodeSessionId);
    }
    await this.host.mcode.close(state.mcodeSessionId);
  }

  private sameBrowserContext(left: CursorBrowserContext, right: CursorBrowserContext): boolean {
    return left.workspaceId === right.workspaceId &&
      left.browserPermissionCapability === right.browserPermissionCapability;
  }

  private releaseBrowserLeases(...leases: Array<{ leaseId: string } | null | undefined>): void {
    const released = new Set<string>();
    for (const lease of leases) {
      if (!lease || released.has(lease.leaseId)) continue;
      released.add(lease.leaseId);
      this.browserAutomationLease.release(lease.leaseId);
    }
  }

  private async cleanupSpawnFailure(
    sessionId: string,
    state: CursorAcpSessionEntry | undefined,
    ...leases: Array<{ leaseId: string } | null | undefined>
  ): Promise<void> {
    this.releaseBrowserLeases(...leases);
    this.browserAutomationLease.releaseSession(this.id, sessionId);
    this.pendingBrowserLeases.delete(sessionId);
    this.pendingBrowserContext.delete(sessionId);
    this.pendingBrowserGrants.delete(sessionId);
    this.pendingBrowserGrantContext.delete(sessionId);
    this.liveSessionIds.delete(sessionId);
    await state?.acpRuntime?.close();
  }

  /** A pooled session must be discarded before reuse if its process identity or launch context changed. */
  isStale(state: CursorSessionState, args: { cwd: string; permissionMode: string }): boolean {
    const dead = state.child.exitCode != null || state.child.signalCode != null;
    if (dead) return true;
    const pm: "full" | "default" = args.permissionMode === "full" ? "full" : "default";
    return state.permissionMode !== pm ||
      state.cwd !== args.cwd ||
      state.processIdentity !== cursorAcpProcessIdentity(
        this.settingsService.get(),
        pm,
        this.host.runtime.platform,
      );
  }

  private async spawnChild(
    mcodeSessionId: string,
    threadId: string,
    cwd: string,
    permissionMode: "full" | "default",
    settings: Settings,
  ): Promise<CursorAcpSessionEntry> {
    return this.getProcessSpawner().spawn(
      mcodeSessionId,
      threadId,
      cwd,
      permissionMode,
      settings,
    );
  }

  private async openSessionWithOptionalMcode(
    initialState: CursorAcpSessionEntry,
    resume: boolean,
    mcode: ProviderMcodeAttachment | null,
    settings: Settings,
  ): Promise<{ state: CursorAcpSessionEntry; reloaded: boolean; mcode: ProviderMcodeAttachment | null }> {
    try {
      return {
        state: initialState,
        reloaded: await this.openLogicalSession(initialState, resume, buildCursorMcodeMcpServers(mcode)),
        mcode,
      };
    } catch (error) {
      if (error instanceof SessionRecoveryFailedError || !mcode) throw error;

      logger.warn("Cursor mcode MCP prevented session startup; retrying without it", {
        threadId: initialState.threadId,
        error: error instanceof Error ? error.message : String(error),
      });
      await this.closeMcodeBestEffort(initialState);
      const fallbackState = await this.spawnChild(
        initialState.mcodeSessionId,
        initialState.threadId,
        initialState.cwd,
        initialState.permissionMode,
        settings,
      );
      fallbackState.activeTurnState = initialState.activeTurnState;
      if (fallbackState.activeTurnState) {
        const routing = this.turnRoutingByState.get(fallbackState.activeTurnState)
          ?? this.pendingTurnRoutings.get(fallbackState.mcodeSessionId);
        if (routing) this.turnRoutingByState.set(fallbackState.activeTurnState, routing);
      }
      try {
        return {
          state: fallbackState,
          reloaded: await this.openLogicalSession(fallbackState, resume),
          mcode: null,
        };
      } catch (fallbackError) {
        await fallbackState.acpRuntime.close();
        throw fallbackError;
      }
    }
  }

  private async closeMcodeBestEffort(entry: CursorAcpSessionEntry): Promise<void> {
    try {
      await this.host.mcode.close(entry.mcodeSessionId);
    } catch (error) {
      logger.warn("Cursor mcode MCP cleanup failed", {
        threadId: entry.threadId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Ensures `entry.acpSessionId` is ready through a new, resumed, or loaded session. */
  private async openLogicalSession(
    entry: CursorAcpSessionEntry,
    resume: boolean,
    mcpServers: McpServer[] = [],
  ): Promise<boolean> {
    if (entry.acpSessionId && entry.acpRuntime.state.sessionId) return true;

    const stored = this.sdkSessionIds.get(entry.mcodeSessionId);
    if (resume && stored) entry.acpSessionId = stored;
    const opened = await entry.acpRuntime.openSession({
      resumeFrom: resume ? stored : undefined,
      cwd: entry.cwd,
      mcpServers,
    });
    entry.replayTurnState = null;
    entry.acpSessionId = opened.sessionId;
    this.sdkSessionIds.set(entry.mcodeSessionId, opened.sessionId);
    this.publishCursorEvent(this.turnRoutingForEntry(entry), {
      type: AgentEventType.System,
      threadId: entry.threadId,
      subtype: `sdk_session_id:${opened.sessionId}`,
    } satisfies AgentEvent, this.acpSessionIdentities(entry));
    return opened.reloaded;
  }

  private async applyModel(entry: CursorAcpSessionEntry, model: string): Promise<void> {
    const trimmed = model.trim();
    if (!trimmed || !entry.acpSessionId) return;

    const paired = entry.cursorModelAppliedPair;
    if (
      paired &&
      paired.acpSessionId === entry.acpSessionId &&
      paired.modelId === trimmed
    ) {
      return;
    }

    try {
      await entry.connection.unstable_setSessionModel({
        sessionId: entry.acpSessionId,
        modelId: trimmed,
      });
      entry.cursorModelAppliedPair = { acpSessionId: entry.acpSessionId, modelId: trimmed };
    } catch (err: unknown) {
      entry.cursorModelAppliedPair = null;
      logger.debug("Cursor ACP setSessionModel noop", {
        threadId: entry.threadId,
        error: String(err),
      });
    }
  }

  /** Replaces a failed ACP connection only when its logical session can be recovered. */
  private async replaceCursorSessionAfterTransientFailure(
    dead: CursorAcpSessionEntry,
  ): Promise<CursorAcpSessionEntry | undefined> {
    const sessionId = dead.mcodeSessionId;
    const logicalSessionId = this.sdkSessionIds.get(sessionId);
    // ACP session updates identify only the logical session, so a failed stream
    // cannot safely share callbacks with a retry for that same session.
    dead.activeTurnState = null;
    dead.replayTurnState = null;
    this.logAcpChildFailure(dead, "Transient ACP prompt failure");
    await this.runtime.stop(sessionId);
    if (!logicalSessionId) return undefined;
    const browserStage = this.browserAutomationLease.isConfigured() && dead.browserHttpMcpSupported
      ? this.browserAutomationLease.stage({
        providerId: this.id,
        providerSessionId: logicalSessionId,
        mcodeSessionId: sessionId,
        threadId: dead.threadId,
        workspaceId: dead.workspaceId,
        permissionCapability: dead.browserPermissionCapability,
      })
      : undefined;
    if (browserStage) {
      this.pendingBrowserLeases.set(sessionId, browserStage);
      this.pendingBrowserContext.set(sessionId, {
        workspaceId: dead.workspaceId,
        browserPermissionCapability: dead.browserPermissionCapability,
      });
    }
    let fresh: CursorAcpSessionEntry;
    try {
      fresh = await this.runtime.acquire({
        sessionId,
        threadId: dead.threadId,
        cwd: dead.cwd,
        permissionMode: dead.permissionMode,
        resumeFrom: logicalSessionId,
      });
    } catch (error) {
      if (browserStage) this.browserAutomationLease.release(browserStage.leaseId);
      this.pendingBrowserLeases.delete(sessionId);
      this.pendingBrowserContext.delete(sessionId);
      throw error;
    }
    this.pendingBrowserLeases.delete(sessionId);
    this.pendingBrowserContext.delete(sessionId);
    fresh.stickyHeavyInstructionsSent = dead.stickyHeavyInstructionsSent;
    fresh.cursorPromptOrdinal = dead.cursorPromptOrdinal;
    fresh.mcodeRuntimeInstructionsSent = carryCursorMcodeSentState(
      fresh.mcodeLogicalSessionReloaded,
      dead.mcodeRuntimeInstructionsSent,
    );
    fresh.lastUsedAt = Date.now();
    logger.info("Cursor ACP subprocess respawned after disconnect", {
      threadId: fresh.threadId,
      acpSessionId: this.sdkSessionIds.get(sessionId),
      childPid: fresh.child.pid,
    });
    return fresh;
  }

  /** Logs bounded child metadata after a transient ACP prompt failure. */
  private logAcpChildFailure(entry: CursorAcpSessionEntry, error: string): void {
    const cursorCfg = this.settingsService.get().provider.cursor;
    const stderrTail =
      cursorCfg.verboseFailureLogs && entry.stderrTailLines.length > 0
        ? entry.stderrTailLines.slice(-16)
        : undefined;
    logger.warn("Cursor ACP prompt failed on connection", {
      threadId: entry.threadId,
      acpSessionId: entry.acpSessionId,
      promptOrdinal: entry.cursorPromptOrdinal,
      childPid: entry.child.pid,
      childExitCode: entry.child.exitCode,
      childSignalCode: entry.child.signalCode,
      verboseFailureLogs: cursorCfg.verboseFailureLogs,
      stderrTail,
      error,
    });
  }

}
