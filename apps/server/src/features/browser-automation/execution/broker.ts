import type { WebSocket } from "ws";
import * as NodeCrypto from "node:crypto";
import { Clock, Context, Effect, Layer } from "effect";
import { startBoundary } from "@mcode/shared/effect";
import { BROWSER_AUTOMATION_CONTRACT_VERSION, BROWSER_AUTOMATION_MAX_PENDING_REQUESTS, BrowserAutomationHostDispatchTargetSchema, BrowserAutomationHostDispatchSchema, BrowserAutomationHostRegistrationSchema, BrowserAutomationRequestSchema, BrowserAutomationResponseSchema, type BrowserAutomationErrorCode, type BrowserAutomationActStep, type BrowserAutomationHostRegistration, type BrowserAutomationHostDispatchTarget, type BrowserAutomationHostDispatch, type BrowserAutomationRequest, type BrowserAutomationResponse, type BrowserAutomationOperation, type BrowserAutomationPublicOperation, type BrowserAutomationRequestOperation } from "@mcode/contracts/models/browser-automation";
import { sendToClient } from "../../../application/transport/push.js";
import type { BrowserAutomationCredentialClaims } from "../access/credential-registry.js";
import {
  BrowserAutomationTelemetry,
  browserAutomationTerminalFields,
  type BrowserAutomationNightlyEvidenceReport,
  type BrowserAutomationTelemetryEvent,
  type BrowserAutomationTelemetryStage,
} from "../observability/telemetry.js";

interface RegisteredHost {
  socket: WebSocket;
  registration: BrowserAutomationHostRegistration;
  generation: number;
  lastHeartbeatAt: number;
  pending: number;
  heartbeatTimer?: () => void;
  targets: Map<string, BrowserAutomationHostDispatchTarget>;
  targetGenerationTombstones: Map<string, { generation: number; windowId: number }>;
}

interface PendingRequest {
  host: RegisteredHost;
  providerId: string;
  request: BrowserAutomationRequest;
  target?: BrowserAutomationHostDispatchTarget;
  dispatch?: BrowserAutomationHostDispatch;
  resolve: (response: BrowserAutomationResponse) => void;
  timer: () => void;
  startedAt: number;
  credentialOperations: readonly BrowserAutomationPublicOperation[];
}

interface OpenReplayRecord {
  readonly fingerprint: string;
  readonly promise: Promise<BrowserAutomationResponse>;
  host?: RegisteredHost;
  target?: BrowserAutomationHostDispatchTarget;
  lastUsedAt: number;
}

interface ActReplayRecord {
  readonly fingerprint: string;
  readonly promise: Promise<BrowserAutomationResponse>;
  lastUsedAt: number;
}

interface EvaluateReplayRecord {
  readonly fingerprint: string;
  readonly promise: Promise<BrowserAutomationResponse>;
  lastUsedAt: number;
}

interface TabsReplayRecord {
  readonly fingerprint: string;
  readonly promise: Promise<BrowserAutomationResponse>;
  lastUsedAt: number;
}

/** Content-free reliability counters for the browser automation broker. */
export interface BrowserAutomationReliabilityCounters {
  dispatched: number;
  succeeded: number;
  failed: number;
  timedOut: number;
  interrupted: number;
  truncated: number;
  hostLosses: number;
  capacityRejected: number;
  latencyTotalMs: number;
  latencyMaxMs: number;
  /** Round-trip timing from broker admission through host response settlement. */
  roundTripLatency: BrowserAutomationLatencyPercentiles;
}

/** Percentiles over the bounded Browser broker round-trip window. */
export interface BrowserAutomationLatencyPercentiles {
  samples: number;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
}

/** Function used by the broker to deliver a directed, validated push event. */
export type BrowserAutomationDirectedSender = (
  socket: WebSocket,
  channel: "browserAutomation.bootstrap" | "browserAutomation.request" | "browserAutomation.cancel" | "browserAutomation.sessionRelease",
  data: unknown,
) => boolean;

/** Reason sent to a renderer when a provider-session-owned Browser lifecycle ends. */
export type BrowserAutomationSessionReleaseReason = "credential-revoked" | "provider-session-ended";

/** Server-derived identity and workspace scope expected for one renderer connection. */
export interface BrowserAutomationHostConnectionAuthorization {
  desktopInstanceId: string;
  worktreeIdentity: string;
  allowedWorkspaceIds: readonly string[];
  /** Whether this connection may register the development-only web runtime. */
  allowWebRuntime?: boolean;
}

/** Options controlling browser host routing, timing, and delivery. */
export interface BrowserAutomationBrokerOptions {
  send?: BrowserAutomationDirectedSender;
  now?: () => number;
  maxPendingRequests?: number;
  maxAssignments?: number;
  assignmentTtlMs?: number;
  hostHeartbeatTimeoutMs?: number;
  maxHosts?: number;
  maxTargets?: number;
  maxLatencySamples?: number;
  telemetry?: BrowserAutomationTelemetry;
}

const PUBLIC_OPERATIONS = new Set<string>(["open", "inspect", "act", "tabs", "evaluate"]);

function isPublicOperation(
  operation: BrowserAutomationRequestOperation,
): operation is BrowserAutomationPublicOperation {
  return PUBLIC_OPERATIONS.has(operation);
}
const MAX_LATENCY_SAMPLES = 256;
const MAX_LATENCY_SAMPLE_MS = 24 * 60 * 60 * 1_000;

function validateBrokerLimit(value: number, minimum: number, maximum: number, message: string): void {
  if (!Number.isInteger(value) || value < minimum || value > maximum) throw new Error(message);
}

type BrowserInspectResult = Extract<
  Extract<BrowserAutomationResponse, { ok: true }>['result'],
  { operation: "inspect" }
>;

function optionValue<T>(value: T | undefined, fallback: T): T {
  return value ?? fallback;
}

function browserV2Recovery(code: BrowserAutomationErrorCode): "inspect" | "reopen" | "wait" | "yield_to_user" | "do_not_retry" {
  switch (code) {
    case "CAPABILITY_CHANGED":
    case "STALE_TARGET_GENERATION":
    case "STALE_CONTROL_EPOCH":
      return "inspect";
    case "TAB_UNAVAILABLE":
    case "TARGET_NOT_FOUND":
      return "reopen";
    case "HOST_UNAVAILABLE":
    case "BROWSER_BUSY":
    case "TIMEOUT":
      return "wait";
    case "HUMAN_INTERRUPTED":
      return "yield_to_user";
    default:
      return "do_not_retry";
  }
}

function failure(
  request: BrowserAutomationRequest,
  code: BrowserAutomationErrorCode,
  message: string,
  retryable: boolean,
  recovery: ReturnType<typeof browserV2Recovery> = browserV2Recovery(code),
): BrowserAutomationResponse {
  return {
    contractVersion: BROWSER_AUTOMATION_CONTRACT_VERSION,
    requestId: request.requestId,
    sequence: request.sequence,
    ok: false,
    error: {
      code,
      message,
      retryable,
      stage: code === "TAB_UNAVAILABLE" || code === "BROWSER_BUSY" ? "allocation" : "transport",
      effect: "none",
      recovery,
      correlationId: request.requestId,
    },
  };
}

/** A named tab outside the thread is a bad reference, so the agent re-reads the tab list instead of reopening. */
function unlistedTabFailure(request: BrowserAutomationRequest): BrowserAutomationResponse {
  return failure(request, "TAB_UNAVAILABLE", "That tab is not open in this thread; browser_inspect lists the thread's tabs", false, "inspect");
}

function assignmentKeyParts(
  providerId: string,
  providerSessionId: string,
  worktreeIdentity: string,
  workspaceId: string,
  threadId: string,
): string {
  return JSON.stringify([
    providerId,
    providerSessionId,
    worktreeIdentity,
    workspaceId,
    threadId,
  ]);
}

function assignmentKey(claims: BrowserAutomationCredentialClaims): string {
  return assignmentKeyParts(
    claims.providerId,
    claims.providerSessionId,
    claims.worktreeIdentity,
    claims.workspaceId,
    claims.threadId,
  );
}

function pendingKey(host: RegisteredHost, requestId: string, sequence: number): string {
  return JSON.stringify([host.registration.hostId, host.generation, requestId, sequence]);
}

function targetKey(target: Pick<BrowserAutomationHostDispatchTarget, "threadId" | "tabId">): string {
  return JSON.stringify([target.threadId, target.tabId]);
}

function openReplayKey(
  providerId: string,
  request: Pick<BrowserAutomationRequest, "providerSessionId" | "workspaceId" | "threadId"> & {
    args?: { idempotencyKey?: string };
  },
): string | null {
  const key = request.args?.idempotencyKey;
  if (!key) return null;
  return JSON.stringify([providerId, request.providerSessionId, request.workspaceId, request.threadId, key]);
}

function actReplayKey(providerId: string, request: Extract<BrowserAutomationRequest, { operation: "act" }>): string {
  return JSON.stringify([providerId, request.providerSessionId, request.workspaceId, request.threadId, request.args.idempotencyKey]);
}

function evaluateReplayKey(providerId: string, request: Extract<BrowserAutomationRequest, { operation: "evaluate" }>): string {
  return JSON.stringify([providerId, request.providerSessionId, request.workspaceId, request.threadId, request.args.idempotencyKey]);
}

function hashExpression(expression: string): string {
  return NodeCrypto.createHash("sha256").update(expression, "utf8").digest("hex");
}

function tabsReplayKey(providerId: string, request: Extract<BrowserAutomationRequest, { operation: "tabs" }>): string {
  return JSON.stringify([providerId, request.providerSessionId, request.workspaceId, request.threadId, request.args.idempotencyKey]);
}

function sessionRoutingKey(providerId: string, providerSessionId: string): string {
  return JSON.stringify([providerId, providerSessionId]);
}

function targetsMatch(
  left: BrowserAutomationHostDispatchTarget,
  right: BrowserAutomationHostDispatchTarget,
): boolean {
  return left.desktopInstanceId === right.desktopInstanceId &&
    left.windowId === right.windowId &&
    left.connectionGeneration === right.connectionGeneration &&
    left.threadId === right.threadId &&
    left.tabId === right.tabId &&
    left.targetGeneration === right.targetGeneration;
}

interface RoutingCandidate {
  host: RegisteredHost;
  target: BrowserAutomationHostDispatchTarget;
}

interface HostSelectionCandidate {
  host: RegisteredHost;
  target: BrowserAutomationHostDispatchTarget | undefined;
}

function comparePriority(left: readonly number[], right: readonly number[]): number {
  for (let index = 0; index < left.length; index++) {
    const difference = (right[index] ?? 0) - (left[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

function targetPriority(candidate: RoutingCandidate): number[] {
  return [
    Number(candidate.target.focused),
    Number(candidate.target.active),
    candidate.target.lastUsedAt,
    -candidate.host.pending,
    -candidate.host.generation,
    -candidate.target.windowId,
  ];
}

function compareRoutingCandidates(left: RoutingCandidate, right: RoutingCandidate): number {
  return comparePriority(targetPriority(left), targetPriority(right)) || left.target.tabId.localeCompare(right.target.tabId);
}

function selectedHostPriority(candidate: HostSelectionCandidate): number[] {
  return [
    Number(candidate.target !== undefined),
    Number(candidate.target?.focused ?? false),
    Number(candidate.target?.active ?? false),
    candidate.target?.lastUsedAt ?? 0,
    -candidate.host.pending,
    -candidate.host.generation,
  ];
}

function compareSelectedHosts(left: HostSelectionCandidate, right: HostSelectionCandidate): number {
  return comparePriority(selectedHostPriority(left), selectedHostPriority(right));
}

function isExactTargetReplacement(
  oldTarget: BrowserAutomationHostDispatchTarget,
  replacement: BrowserAutomationHostDispatchTarget,
): boolean {
  return replacement.desktopInstanceId === oldTarget.desktopInstanceId &&
    replacement.windowId === oldTarget.windowId &&
    replacement.connectionGeneration === oldTarget.connectionGeneration &&
    replacement.targetGeneration === oldTarget.targetGeneration + 1;
}

function incrementBounded(value: number, amount = 1): number {
  return Math.min(Number.MAX_SAFE_INTEGER, value + Math.max(0, amount));
}

function latencyPercentile(sorted: readonly number[], quantile: number): number | null {
  if (sorted.length === 0) return null;
  const index = Math.max(0, Math.ceil(sorted.length * quantile) - 1);
  return sorted[index] ?? null;
}

function summarizeLatency(values: readonly number[]): BrowserAutomationLatencyPercentiles {
  const sorted = [...values].sort((left, right) => left - right);
  return {
    samples: sorted.length,
    p50Ms: latencyPercentile(sorted, 0.5),
    p95Ms: latencyPercentile(sorted, 0.95),
    p99Ms: latencyPercentile(sorted, 0.99),
  };
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? value as Record<string, unknown>
    : undefined;
}

function hasTruncation(value: unknown): boolean {
  return objectRecord(value)?.truncated === true;
}

function responseTruncationCandidates(result: Record<string, unknown>): unknown[] {
  const snapshot = objectRecord(result.snapshot);
  const screenshot = objectRecord(result.screenshot);
  const snapshotScreenshot = objectRecord(snapshot?.screenshot);
  return [
    result.truncation,
    screenshot?.truncation,
    snapshot?.visibleTextTruncation,
    snapshot?.elementsTruncation,
    snapshot?.accessibilityTruncation,
    snapshot?.consoleTruncation,
    snapshot?.networkTruncation,
    snapshot?.actionsTruncation,
    snapshotScreenshot?.truncation,
  ];
}

function responseWasTruncated(response: BrowserAutomationResponse): boolean {
  if (!response.ok) return false;
  const result = response.result as unknown as Record<string, unknown>;
  return responseTruncationCandidates(result).some(hasTruncation);
}

function requestWaitsForPage(request: BrowserAutomationRequest): boolean {
  if (request.operation !== "act") return false;
  return request.args.steps.some((step: BrowserAutomationActStep) =>
    step.operation === "wait" ||
    step.operation === "assert" ||
    step.operation === "navigate" ||
    step.operation === "reload" ||
    step.operation === "back" ||
    step.operation === "forward",
  );
}

function negotiatedOperations(pending: PendingRequest): BrowserAutomationPublicOperation[] {
  const allowed = new Set<string>(pending.credentialOperations);
  const available = new Set(
    pending.host.registration.capabilities
      .filter((capability) => capability.available)
      .map((capability) => capability.operation),
  );
  return pending.host.registration.executorDescriptor.operations.filter(
    (operation): operation is BrowserAutomationPublicOperation => allowed.has(operation) && available.has(operation),
  );
}

function inspectObservationReference(result: BrowserInspectResult): string | undefined {
  return typeof result.observationRef === "string" && result.observationRef.length > 0
    ? result.observationRef
    : undefined;
}

function inspectCapabilities(
  capabilities: BrowserAutomationPublicOperation[],
  observationRef: string | undefined,
): BrowserAutomationPublicOperation[] {
  return observationRef || !capabilities.includes("act")
    ? capabilities
    : capabilities.filter((operation) => operation !== "act");
}

/** The thread tab the user holds, if any. ADR-0029 makes the hold thread-wide, so it blocks effects on every tab. */
function userHeldTarget(host: RegisteredHost, threadId: string): BrowserAutomationHostDispatchTarget | undefined {
  return [...host.targets.values()].find((target) => target.threadId === threadId && target.controller?.controller === "human");
}

function inspectReadiness(
  target: BrowserAutomationHostDispatchTarget | undefined,
  userHeld: BrowserAutomationHostDispatchTarget | undefined,
): { ready: boolean; state: "ready" | "target-unavailable" | "human-control"; reason?: string } {
  if (!target) return { ready: false, state: "target-unavailable", reason: "Visible browser target is unavailable" };
  if (userHeld) return { ready: false, state: "human-control", reason: "Visible Preview is under human control" };
  return { ready: true, state: "ready" };
}

function boundedInspectSnapshot(
  snapshot: BrowserInspectResult["snapshot"],
  maxSnapshotChars: number,
): BrowserInspectResult["snapshot"] {
  if (!snapshot || snapshot.visibleText.length <= maxSnapshotChars) return snapshot;
  return {
    ...snapshot,
    visibleText: snapshot.visibleText.slice(0, maxSnapshotChars),
    visibleTextTruncation: {
      truncated: true as const,
      originalCount: snapshot.visibleText.length,
      reason: "character-limit" as const,
    },
  };
}

/**
 * Hosts list a thread's tabs without their holder, so each listed tab takes the
 * controller the broker admits effects against.
 */
function inspectTabs(
  responseTabs: BrowserInspectResult["tabs"],
  target: BrowserAutomationHostDispatchTarget | undefined,
  host: RegisteredHost,
): BrowserInspectResult["tabs"] {
  const tabs = target ? [target, ...responseTabs.filter((tab) => tab.tabId !== target.tabId)] : responseTabs;
  return tabs.map(({ controller: _reported, ...tab }) => {
    const controller = host.targets.get(targetKey(tab))?.controller;
    return controller ? { ...tab, controller } : tab;
  });
}

function inspectGuidance(
  descriptor: RegisteredHost["registration"]["executorDescriptor"],
  userHeld: BrowserAutomationHostDispatchTarget | undefined,
  capabilities: BrowserAutomationPublicOperation[],
): string {
  if (userHeld) return "The user has control of the Browser. browser_inspect can still read any tab. Do not act until browser_inspect reports ready; the user hands control back.";
  return `Visible browser executor (${descriptor.runtime}) supports: ${capabilities.join(", ") || "none"}.`;
}

function shapeNegotiatedResponse(
  response: BrowserAutomationResponse,
  pending: PendingRequest,
): BrowserAutomationResponse {
  if (!response.ok) return response;
  const descriptor = pending.host.registration.executorDescriptor;
  if (response.result.operation !== "inspect") return response;
  const negotiated = negotiatedOperations(pending);
  const observationRef = inspectObservationReference(response.result);
  const capabilities = inspectCapabilities(negotiated, observationRef);
  const diagnostics = response.result.diagnostics?.slice(0, descriptor.constraints.maxDiagnostics);
  const userHeld = userHeldTarget(pending.host, pending.request.threadId);
  return {
    ...response,
    result: {
      ...response.result,
      readiness: inspectReadiness(pending.target, userHeld),
      target: pending.target && { threadId: pending.target.threadId, tabId: pending.target.tabId, targetGeneration: pending.target.targetGeneration, sticky: true },
      tabs: inspectTabs(response.result.tabs, pending.target, pending.host).slice(0, descriptor.constraints.maxTabs),
      snapshot: boundedInspectSnapshot(response.result.snapshot, descriptor.constraints.maxSnapshotChars),
      ...(diagnostics ? { diagnostics } : {}),
      ...(observationRef ? { observationRef } : !negotiated.includes("act") ? { observationRef: NodeCrypto.randomUUID() } : {}),
      capabilities,
      capabilityRevision: descriptor.capabilityRevision,
      guidance: inspectGuidance(descriptor, userHeld, capabilities).slice(0, 4_000),
    },
  };
}

function registrationDescriptor(input: unknown): { runtime?: unknown } | undefined {
  return typeof input === "object" && input !== null
    ? (input as { executorDescriptor?: { runtime?: unknown } }).executorDescriptor
    : undefined;
}

function assertRegistrationRuntime(
  input: unknown,
  registration: BrowserAutomationHostRegistration,
  authorization: BrowserAutomationHostConnectionAuthorization | null,
): void {
  const descriptor = registrationDescriptor(input);
  if (descriptor && descriptor.runtime !== registration.runtime) {
    throw new Error("Browser automation executor descriptor runtime does not match host runtime");
  }
  if (registration.runtime === "web" && authorization?.allowWebRuntime !== true) {
    throw new Error("Browser automation web host registration is disabled");
  }
  if (registration.runtime !== "web" && registration.targetIdentity) {
    throw new Error("Browser automation target identity is reserved for web hosts");
  }
}

function assertRegistrationScope(
  registration: BrowserAutomationHostRegistration,
  authorization: BrowserAutomationHostConnectionAuthorization | null,
): asserts authorization is BrowserAutomationHostConnectionAuthorization {
  if (!authorization || registration.workspaceIds.some((workspaceId) => !authorization.allowedWorkspaceIds.includes(workspaceId))) {
    throw new Error("Browser automation host registration is not authorized for this connection");
  }
}

function assertTargetIdentity(registration: BrowserAutomationHostRegistration, suppliedDesktopInstanceId: string): void {
  const targetIdentity = registration.targetIdentity;
  if (!targetIdentity) return;
  if (targetIdentity.worktreeIdentity !== registration.worktreeIdentity) {
    throw new Error("Browser automation target identity does not match its authorized worktree");
  }
  if (targetIdentity.connectionId !== suppliedDesktopInstanceId && targetIdentity.connectionId !== "pending-desktop") {
    throw new Error("Browser automation target identity does not match its connection");
  }
  if (!registration.workspaceIds.includes(targetIdentity.workspaceId)) {
    throw new Error("Browser automation target identity workspace is not authorized");
  }
}

function trustedRegistration(
  input: unknown,
  authorization: BrowserAutomationHostConnectionAuthorization | null,
): BrowserAutomationHostRegistration {
  const registration = BrowserAutomationHostRegistrationSchema().parse(input);
  assertRegistrationRuntime(input, registration, authorization);
  assertRegistrationScope(registration, authorization);
  const trusted = {
    ...registration,
    desktopInstanceId: authorization.desktopInstanceId,
    worktreeIdentity: authorization.worktreeIdentity,
  };
  assertTargetIdentity(trusted, registration.desktopInstanceId);
  return trusted;
}

/** Routes scoped browser requests to one sticky, capability-compatible renderer host. */
export class BrowserAutomationBroker {
  private readonly hostsBySocket = new Map<WebSocket, RegisteredHost>();
  private readonly assignments = new Map<string, { host: RegisteredHost; targetKey: string; lastUsedAt: number }>();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly send: BrowserAutomationDirectedSender;
  private readonly now: () => number;
  private readonly maxPendingRequests: number;
  private readonly maxAssignments: number;
  private readonly assignmentTtlMs: number;
  private readonly hostHeartbeatTimeoutMs: number;
  private readonly maxHosts: number;
  private readonly maxTargets: number;
  private readonly maxLatencySamples: number;
  private readonly telemetry: BrowserAutomationTelemetry;
  private readonly openReplay = new Map<string, OpenReplayRecord>();
  private readonly actReplay = new Map<string, ActReplayRecord>();
  private readonly evaluateReplay = new Map<string, EvaluateReplayRecord>();
  private readonly browserMutations = new Map<string, string>();
  private readonly tabsReplay = new Map<string, TabsReplayRecord>();
  private readonly sessionHosts = new Map<string, RegisteredHost>();
  private readonly latencySamples: number[] = [];
  private latencySampleCursor = 0;
  private nextGeneration = 1;
  private readonly reliability: BrowserAutomationReliabilityCounters = {
    dispatched: 0,
    succeeded: 0,
    failed: 0,
    timedOut: 0,
    interrupted: 0,
    truncated: 0,
    hostLosses: 0,
    capacityRejected: 0,
    latencyTotalMs: 0,
    latencyMaxMs: 0,
    roundTripLatency: { samples: 0, p50Ms: null, p95Ms: null, p99Ms: null },
  };

  constructor(
    options: BrowserAutomationBrokerOptions,
    private readonly effectContext: Context.Context<never> = Context.empty(),
  ) {
    this.send = optionValue(options.send, sendToClient);
    const clock = Context.get(effectContext, Clock.Clock);
    this.now = optionValue(options.now, () => clock.currentTimeMillisUnsafe());
    this.maxPendingRequests = optionValue(options.maxPendingRequests, BROWSER_AUTOMATION_MAX_PENDING_REQUESTS);
    this.maxAssignments = optionValue(options.maxAssignments, 256);
    this.assignmentTtlMs = optionValue(options.assignmentTtlMs, 30 * 60_000);
    this.hostHeartbeatTimeoutMs = optionValue(options.hostHeartbeatTimeoutMs, 30_000);
    this.maxHosts = optionValue(options.maxHosts, 8);
    this.maxTargets = optionValue(options.maxTargets, 128);
    this.maxLatencySamples = optionValue(options.maxLatencySamples, MAX_LATENCY_SAMPLES);
    this.telemetry = optionValue(options.telemetry, new BrowserAutomationTelemetry());
    this.validateLimits();
  }

  /** Owns one synchronous broker and all its deadlines until the server scope closes. */
  static layer(options: BrowserAutomationBrokerOptions = {}) {
    return Layer.effect(BrowserAutomationEffects)(Effect.gen(function* () {
      const context = yield* Effect.context();
      return yield* Effect.acquireRelease(
        Effect.sync(() => new BrowserAutomationBroker(options, context)),
        (broker) => Effect.sync(() => broker.shutdown()),
      );
    }));
  }

  private schedule(timeoutMs: number, onDeadline: () => void): () => void {
    return startBoundary(Effect.sleep(timeoutMs).pipe(
      Effect.andThen(Effect.sync(onDeadline)),
      Effect.provideContext(this.effectContext),
    ));
  }

  private validateLimits(): void {
    validateBrokerLimit(this.maxPendingRequests, 1, BROWSER_AUTOMATION_MAX_PENDING_REQUESTS, "Browser automation broker capacity is invalid");
    validateBrokerLimit(this.maxAssignments, 1, 4_096, "Browser automation assignment capacity is invalid");
    validateBrokerLimit(this.assignmentTtlMs, 1_000, 24 * 60 * 60_000, "Browser automation assignment TTL is invalid");
    validateBrokerLimit(this.hostHeartbeatTimeoutMs, 1_000, 5 * 60_000, "Browser automation heartbeat timeout is invalid");
    validateBrokerLimit(this.maxHosts, 1, 64, "Browser automation host capacity is invalid");
    validateBrokerLimit(this.maxTargets, 1, 4_096, "Browser automation target capacity is invalid");
    validateBrokerLimit(this.maxLatencySamples, 1, MAX_LATENCY_SAMPLES, "Browser automation latency sample capacity is invalid");
  }

  /** Registers or replaces the single browser host owned by one WebSocket connection. */
  registerHost(
    socket: WebSocket,
    input: unknown,
    authorization: BrowserAutomationHostConnectionAuthorization | null,
  ): { generation: number; desktopInstanceId: string } {
    const registration = trustedRegistration(input, authorization);
    this.disconnect(socket);
    this.replaceExistingHost(registration);
    if (this.hostsBySocket.size >= this.maxHosts) throw new Error("Browser automation host capacity is exhausted");
    const generation = this.nextGeneration++;
    const host: RegisteredHost = {
      socket,
      registration,
      generation,
      lastHeartbeatAt: this.now(),
      pending: 0,
      targets: new Map(),
      targetGenerationTombstones: new Map(),
    };
    host.heartbeatTimer = this.scheduleHeartbeatExpiry(host);
    this.hostsBySocket.set(socket, host);
    return { generation, desktopInstanceId: registration.desktopInstanceId };
  }

  private replaceExistingHost(registration: BrowserAutomationHostRegistration): void {
    const owner = Array.from(this.hostsBySocket.values()).find((host) => host.registration.hostId === registration.hostId);
    if (!owner) return;
    if (owner.registration.desktopInstanceId !== registration.desktopInstanceId || owner.registration.worktreeIdentity !== registration.worktreeIdentity) {
      throw new Error("Browser automation host ID is already registered");
    }
    this.rejectChangedCapabilities(owner, registration);
    this.disconnect(owner.socket);
  }

  private rejectChangedCapabilities(host: RegisteredHost, registration: BrowserAutomationHostRegistration): void {
    if (host.registration.executorDescriptor?.capabilityRevision === registration.executorDescriptor?.capabilityRevision) return;
    for (const [key, pending] of this.pending) {
      if (pending.host === host) {
        this.settle(key, pending, failure(pending.request, "CAPABILITY_CHANGED", "Browser executor capabilities changed; inspect before retrying", false));
      }
    }
  }

  /** Replaces the exact desktop-main-derived targets advertised by one authorized host. */
  updateTargets(
    socket: WebSocket,
    hostId: string,
    generation: number,
    input: unknown,
  ): void {
    const host = this.requireHost(socket, hostId, generation);
    const targets = BrowserAutomationHostDispatchTargetSchema().array().max(64).parse(input);
    this.assertTargetCapacity(host, targets.length);
    const next = this.validatedTargets(host, targets);
    this.invalidateReplacedTargets(host, next);
    this.rememberTargetGenerations(host, next);
    host.targets = next;
  }

  private assertTargetCapacity(host: RegisteredHost, targetCount: number): void {
    const retainedByOtherHosts = Array.from(this.hostsBySocket.values())
      .filter((candidate) => candidate !== host)
      .reduce((count, candidate) => count + candidate.targets.size, 0);
    if (retainedByOtherHosts + targetCount > this.maxTargets) {
      throw new Error("Browser automation target capacity is exhausted");
    }
  }

  private validatedTargets(
    host: RegisteredHost,
    targets: readonly BrowserAutomationHostDispatchTarget[],
  ): Map<string, BrowserAutomationHostDispatchTarget> {
    const next = new Map<string, BrowserAutomationHostDispatchTarget>();
    for (const target of targets) this.addValidatedTarget(host, next, target);
    return next;
  }

  private addValidatedTarget(
    host: RegisteredHost,
    targets: Map<string, BrowserAutomationHostDispatchTarget>,
    target: BrowserAutomationHostDispatchTarget,
  ): void {
    if (target.desktopInstanceId !== host.registration.desktopInstanceId || target.connectionGeneration !== host.generation) {
      throw new Error("Browser automation target identity does not match its authorized host");
    }
    const key = targetKey(target);
    if (targets.has(key)) throw new Error("Browser automation targets must be unique by thread and tab");
    const prior = host.targetGenerationTombstones.get(key);
    if (prior && this.isStaleTargetGeneration(target, prior)) {
      throw new Error("Browser automation target generation is stale");
    }
    targets.set(key, target);
  }

  private isStaleTargetGeneration(
    target: BrowserAutomationHostDispatchTarget,
    prior: { generation: number; windowId: number },
  ): boolean {
    return target.targetGeneration < prior.generation
      || (target.targetGeneration === prior.generation && target.windowId !== prior.windowId);
  }

  private invalidateReplacedTargets(host: RegisteredHost, next: Map<string, BrowserAutomationHostDispatchTarget>): void {
    for (const [key, oldTarget] of host.targets) {
      const replacement = next.get(key);
      if (replacement && replacement.targetGeneration === oldTarget.targetGeneration && replacement.windowId === oldTarget.windowId) continue;
      this.invalidateTarget(host, key, replacement !== undefined && isExactTargetReplacement(oldTarget, replacement));
    }
  }

  private rememberTargetGenerations(host: RegisteredHost, next: Map<string, BrowserAutomationHostDispatchTarget>): void {
    for (const [key, target] of next) {
      host.targetGenerationTombstones.delete(key);
      host.targetGenerationTombstones.set(key, { generation: target.targetGeneration, windowId: target.windowId });
    }
    this.trimTargetTombstones(host, next);
  }

  private trimTargetTombstones(host: RegisteredHost, next: Map<string, BrowserAutomationHostDispatchTarget>): void {
    while (host.targetGenerationTombstones.size > 128) {
      const oldest = host.targetGenerationTombstones.keys().next().value as string | undefined;
      if (!oldest) break;
      if (next.has(oldest)) {
        const current = host.targetGenerationTombstones.get(oldest)!;
        host.targetGenerationTombstones.delete(oldest);
        host.targetGenerationTombstones.set(oldest, current);
      } else host.targetGenerationTombstones.delete(oldest);
    }
  }

  /** Records liveness for the current generation of one registered host. */
  heartbeat(socket: WebSocket, hostId: string, generation: number): void {
    const host = this.requireHost(socket, hostId, generation);
    host.lastHeartbeatAt = this.now();
    this.cancelHeartbeatExpiry(host);
    host.heartbeatTimer = this.scheduleHeartbeatExpiry(host);
  }

  /** Resolves a pending request only when host generation, request, and sequence all match. */
  respond(
    socket: WebSocket,
    hostId: string,
    generation: number,
    input: unknown,
    inputTarget?: unknown,
  ): void {
    const host = this.requireHost(socket, hostId, generation);
    const response = BrowserAutomationResponseSchema().parse(input);
    const responseTarget = inputTarget === undefined
      ? undefined
      : BrowserAutomationHostDispatchTargetSchema().parse(inputTarget);
    const key = pendingKey(host, response.requestId, response.sequence);
    const pending = this.pending.get(key);
    if (!pending) return;
    const negotiatedResponse = shapeNegotiatedResponse(response, pending);
    const responseError = this.responseValidationError(negotiatedResponse, pending, responseTarget);
    if (responseError) return this.settle(key, pending, responseError);
    if (negotiatedResponse.ok && pending.request.operation === "tabs" && negotiatedResponse.result.operation === "tabs") {
      this.updateTabsAssignment(pending, negotiatedResponse.result, responseTarget);
    }
    this.settle(key, pending, negotiatedResponse);
  }

  private responseValidationError(
    response: BrowserAutomationResponse,
    pending: PendingRequest,
    responseTarget: BrowserAutomationHostDispatchTarget | undefined,
  ): BrowserAutomationResponse | undefined {
    if (!response.ok) return undefined;
    if (response.result.operation !== pending.request.operation) {
      return failure(pending.request, "INVALID_REQUEST", "Browser response operation does not match its request", false);
    }
    const evaluationError = this.evaluationResponseError(response, pending);
    if (evaluationError) return evaluationError;
    return pending.target
      ? this.existingTargetResponseError(pending, responseTarget)
      : this.acceptBootstrapResponse(pending, responseTarget);
  }

  private evaluationResponseError(response: Extract<BrowserAutomationResponse, { ok: true }>, pending: PendingRequest): BrowserAutomationResponse | undefined {
    if (pending.request.operation !== "evaluate" || response.result.operation !== "evaluate" || "outcome" in response.result) return undefined;
    return failure(pending.request, "INVALID_REQUEST", "Browser evaluation response is missing its mutation envelope", false);
  }

  private acceptBootstrapResponse(
    pending: PendingRequest,
    responseTarget: BrowserAutomationHostDispatchTarget | undefined,
  ): BrowserAutomationResponse | undefined {
    if (!responseTarget) return failure(pending.request, "INVALID_REQUEST", "Browser bootstrap response is missing its exact target", false);
    const targetError = this.adoptBootstrapTarget(pending, responseTarget);
    if (targetError) return failure(pending.request, "INVALID_REQUEST", targetError, false);
    this.rememberOpenReplayTarget(pending, responseTarget);
    return undefined;
  }

  private existingTargetResponseError(
    pending: PendingRequest,
    responseTarget: BrowserAutomationHostDispatchTarget | undefined,
  ): BrowserAutomationResponse | undefined {
    if (!responseTarget || !pending.target || targetsMatch(responseTarget, pending.target) || this.isTabsResponseTarget(pending, responseTarget)) return undefined;
    const code = targetKey(responseTarget) === targetKey(pending.target) ? "STALE_TARGET_GENERATION" : "INVALID_REQUEST";
    return failure(pending.request, code, "Browser response target does not match its request", false);
  }

  private rememberOpenReplayTarget(pending: PendingRequest, target: BrowserAutomationHostDispatchTarget): void {
    if (pending.request.operation !== "open") return;
    const replayKey = openReplayKey(pending.providerId, pending.request);
    const replay = replayKey ? this.openReplay.get(replayKey) : undefined;
    if (replay) Object.assign(replay, { host: pending.host, target });
  }

  /** Interrupts a pending request after a human or host-side stop signal. */
  cancelFromHost(
    socket: WebSocket,
    hostId: string,
    generation: number,
    requestId: string,
    sequence: number,
    reason: "human-interrupted" | "user-stopped" | "host-shutdown",
  ): void {
    const host = this.requireHost(socket, hostId, generation);
    const key = pendingKey(host, requestId, sequence);
    const pending = this.pending.get(key);
    if (!pending) return;
    const code = reason === "human-interrupted"
      ? "HUMAN_INTERRUPTED"
      : reason === "user-stopped"
        ? "OPERATION_CANCELLED"
        : "HOST_UNAVAILABLE";
    this.settle(
      key,
      pending,
      failure(pending.request, code, "Browser operation was interrupted", code !== "OPERATION_CANCELLED"),
    );
  }

  /** Cancels one exact in-flight request owned by an authenticated provider credential. */
  cancelFromProvider(
    claims: BrowserAutomationCredentialClaims,
    requestId: string,
    sequence: number,
  ): boolean {
    for (const [key, pending] of this.pending) {
      if (
        pending.providerId !== claims.providerId ||
        pending.request.providerSessionId !== claims.providerSessionId ||
        pending.request.providerInstanceId !== claims.mcodeSessionId ||
        pending.request.threadId !== claims.threadId ||
        pending.request.workspaceId !== claims.workspaceId ||
        pending.request.requestId !== requestId ||
        pending.request.sequence !== sequence
      ) continue;
      this.trySend(pending.host.socket, "browserAutomation.cancel", {
        hostId: pending.host.registration.hostId,
        generation: pending.host.generation,
        ...(pending.target ? { target: pending.target } : {}),
        requestId,
        sequence,
        reason: "provider-cancelled",
      });
      this.settle(
        key,
        pending,
        failure(pending.request, "OPERATION_CANCELLED", "Browser operation was cancelled by its provider", false),
      );
      return true;
    }
    return false;
  }

  /** Executes one validated request under credential and host scope constraints. */
  execute(claims: BrowserAutomationCredentialClaims, input: unknown): Promise<BrowserAutomationResponse> {
    this.pruneOpenActAndTabsReplay();
    const parsed = BrowserAutomationRequestSchema().safeParse(input);
    if (!parsed.success) return this.executeInternal(claims, input);
    return this.executeParsedRequest(claims, input, parsed.data);
  }

  private pruneOpenActAndTabsReplay(): void {
    const cutoff = this.now() - 30 * 60_000;
    this.pruneReplayEntries(this.openReplay, cutoff);
    this.pruneReplayEntries(this.actReplay, cutoff);
    this.pruneReplayEntries(this.tabsReplay, cutoff);
  }

  private pruneReplayEntries<T extends { lastUsedAt: number }>(entries: Map<string, T>, cutoff: number): void {
    for (const [key, entry] of entries) {
      if (entry.lastUsedAt < cutoff) entries.delete(key);
    }
  }

  private executeParsedRequest(
    claims: BrowserAutomationCredentialClaims,
    input: unknown,
    request: BrowserAutomationRequest,
  ): Promise<BrowserAutomationResponse> {
    switch (request.operation) {
      case "act":
        return this.executeAct(claims, request);
      case "evaluate":
        return this.executeEvaluate(claims, request);
      case "tabs":
        return this.executeTabs(claims, request);
      case "open":
        return this.executeOpen(claims, input, request);
      default:
        return this.executeInternal(claims, input);
    }
  }

  private executeOpen(
    claims: BrowserAutomationCredentialClaims,
    input: unknown,
    request: Extract<BrowserAutomationRequest, { operation: "open" }>,
  ): Promise<BrowserAutomationResponse> {
    if (!request.args.idempotencyKey) return this.executeInternal(claims, input);
    const replayKey = openReplayKey(claims.providerId, request);
    if (!replayKey) return this.executeInternal(claims, input);
    const replay = this.existingOpenReplay(claims, request, replayKey);
    if (replay) return replay;
    return this.executeFreshOpen(claims, request, replayKey);
  }

  private existingOpenReplay(
    claims: BrowserAutomationCredentialClaims,
    request: Extract<BrowserAutomationRequest, { operation: "open" }>,
    replayKey: string,
  ): Promise<BrowserAutomationResponse> | undefined {
    const fingerprint = JSON.stringify({ url: request.args.url ?? null });
    const existing = this.openReplay.get(replayKey);
    if (!existing) return undefined;
    existing.lastUsedAt = this.now();
    if (existing.fingerprint !== fingerprint) {
      return this.finishWithoutDispatch(claims, request, failure(request, "IDEMPOTENCY_CONFLICT", "The idempotency key was already used with different browser_open arguments", false));
    }
    return existing.promise.then((response) => this.finishReplay(claims, request, response));
  }

  private executeFreshOpen(
    claims: BrowserAutomationCredentialClaims,
    request: Extract<BrowserAutomationRequest, { operation: "open" }>,
    replayKey: string,
  ): Promise<BrowserAutomationResponse> {
    const sessionKey = sessionRoutingKey(claims.providerId, claims.providerSessionId);
    if (this.browserMutations.has(sessionKey)) {
      return this.finishWithoutDispatch(claims, request, failure(request, "BROWSER_BUSY", "Another browser mutation is active for this provider session", true));
    }
    const mutationToken = NodeCrypto.randomUUID();
    this.browserMutations.set(sessionKey, mutationToken);
    const releaseMutation = (): void => {
      if (this.browserMutations.get(sessionKey) === mutationToken) this.browserMutations.delete(sessionKey);
    };
    const bootstrapHost = this.resolveBootstrapHost(claims, request);
    if (!bootstrapHost) return this.executeInternal(claims, request).finally(releaseMutation);
    let resolveReplay!: (response: BrowserAutomationResponse) => void;
    const replayPromise = new Promise<BrowserAutomationResponse>((resolve) => {
      resolveReplay = resolve;
    });
    const replayRecord: OpenReplayRecord = {
      fingerprint: JSON.stringify({ url: request.args.url ?? null }),
      promise: replayPromise,
      host: bootstrapHost,
      lastUsedAt: this.now(),
    };
    this.openReplay.set(replayKey, replayRecord);
    this.trimReplayEntries(this.openReplay);
    const promise = this.executeInternal(claims, request).finally(releaseMutation);
    void promise.then((response) => {
      resolveReplay(response);
      if (!response.ok && this.openReplay.get(replayKey) === replayRecord) this.openReplay.delete(replayKey);
    });
    return promise;
  }

  private trimReplayEntries(entries: Map<string, unknown>): void {
    while (entries.size > 256) {
      const oldest = entries.keys().next().value as string | undefined;
      if (!oldest) return;
      entries.delete(oldest);
    }
  }

  private executeTabs(
    claims: BrowserAutomationCredentialClaims,
    request: Extract<BrowserAutomationRequest, { operation: "tabs" }>,
  ): Promise<BrowserAutomationResponse> {
    const replayKey = tabsReplayKey(claims.providerId, request);
    const fingerprint = JSON.stringify(request.args);
    const existing = this.tabsReplay.get(replayKey);
    if (existing) {
      existing.lastUsedAt = this.now();
      if (existing.fingerprint !== fingerprint) {
        return this.finishWithoutDispatch(claims, request, failure(request, "IDEMPOTENCY_CONFLICT", "The idempotency key was already used with different browser_tabs arguments", false));
      }
      return existing.promise.then((response) => this.finishReplay(claims, request, response));
    }
    const sessionKey = sessionRoutingKey(claims.providerId, claims.providerSessionId);
    if (this.browserMutations.has(sessionKey)) {
      return this.finishWithoutDispatch(claims, request, failure(request, "BROWSER_BUSY", "Another browser mutation is active for this provider session", true));
    }
    const token = NodeCrypto.randomUUID();
    this.browserMutations.set(sessionKey, token);
    const promise = this.executeInternal(claims, request)
      .catch(() => failure(request, "INTERNAL_ERROR", "Browser mutation failed before a terminal result was produced", false))
      .finally(() => {
        if (this.browserMutations.get(sessionKey) === token) this.browserMutations.delete(sessionKey);
      });
    this.tabsReplay.set(replayKey, { fingerprint, promise, lastUsedAt: this.now() });
    while (this.tabsReplay.size > 256) {
      const oldest = this.tabsReplay.keys().next().value as string | undefined;
      if (!oldest) break;
      this.tabsReplay.delete(oldest);
    }
    return promise;
  }

  private executeAct(
    claims: BrowserAutomationCredentialClaims,
    request: Extract<BrowserAutomationRequest, { operation: "act" }>,
  ): Promise<BrowserAutomationResponse> {
    const cutoff = this.now() - 30 * 60_000;
    for (const [key, record] of this.actReplay) {
      if (record.lastUsedAt < cutoff) this.actReplay.delete(key);
    }
    const replayKey = actReplayKey(claims.providerId, request);
    const fingerprint = JSON.stringify({
      observationRef: request.args.observationRef,
      deadlineMs: request.args.deadlineMs,
      steps: request.args.steps,
    });
    const existing = this.actReplay.get(replayKey);
    if (existing) {
      existing.lastUsedAt = this.now();
      if (existing.fingerprint !== fingerprint) {
        return this.finishWithoutDispatch(claims, request, failure(request, "IDEMPOTENCY_CONFLICT", "The idempotency key was already used with different browser_act arguments", false));
      }
      return existing.promise.then((response) => this.finishReplay(claims, request, response));
    }
    const sessionKey = sessionRoutingKey(claims.providerId, claims.providerSessionId);
    if (this.browserMutations.has(sessionKey)) {
      return this.finishWithoutDispatch(claims, request, failure(request, "BROWSER_BUSY", "Another browser mutation is active for this provider session", true));
    }
    const token = NodeCrypto.randomUUID();
    this.browserMutations.set(sessionKey, token);
    const promise = this.executeInternal(claims, request)
      .catch(() => failure(request, "INTERNAL_ERROR", "Browser mutation failed before a terminal result was produced", false))
      .finally(() => {
        if (this.browserMutations.get(sessionKey) === token) this.browserMutations.delete(sessionKey);
      });
    this.actReplay.set(replayKey, { fingerprint, promise, lastUsedAt: this.now() });
    while (this.actReplay.size > 256) {
      const oldest = this.actReplay.keys().next().value as string | undefined;
      if (!oldest) break;
      this.actReplay.delete(oldest);
    }
    return promise;
  }

  private executeEvaluate(
    claims: BrowserAutomationCredentialClaims,
    request: Extract<BrowserAutomationRequest, { operation: "evaluate" }>,
  ): Promise<BrowserAutomationResponse> {
    const cutoff = this.now() - 30 * 60_000;
    for (const [key, record] of this.evaluateReplay) {
      if (record.lastUsedAt < cutoff) this.evaluateReplay.delete(key);
    }
    const replayKey = evaluateReplayKey(claims.providerId, request);
    const fingerprint = JSON.stringify({
      observationRef: request.args.observationRef,
      deadlineMs: request.args.deadlineMs,
      awaitPromise: request.args.awaitPromise,
      timeoutMs: request.args.timeoutMs,
      expressionSha256: hashExpression(request.args.expression),
    });
    const existing = this.evaluateReplay.get(replayKey);
    if (existing) {
      existing.lastUsedAt = this.now();
      if (existing.fingerprint !== fingerprint) {
        return this.finishWithoutDispatch(claims, request, failure(request, "IDEMPOTENCY_CONFLICT", "The idempotency key was already used with different browser_evaluate arguments", false));
      }
      return existing.promise.then((response) => this.finishReplay(claims, request, response));
    }
    const sessionKey = JSON.stringify([claims.providerId, claims.providerSessionId]);
    if (this.browserMutations.has(sessionKey)) {
      return this.finishWithoutDispatch(claims, request, failure(request, "BROWSER_BUSY", "Another browser mutation is active for this provider session", true));
    }
    const token = NodeCrypto.randomUUID();
    this.browserMutations.set(sessionKey, token);
    const promise = this.executeInternal(claims, request)
      .catch(() => failure(request, "INTERNAL_ERROR", "Browser mutation failed before a terminal result was produced", false))
      .finally(() => {
        if (this.browserMutations.get(sessionKey) === token) this.browserMutations.delete(sessionKey);
      });
    this.evaluateReplay.set(replayKey, { fingerprint, promise, lastUsedAt: this.now() });
    while (this.evaluateReplay.size > 256) {
      const oldest = this.evaluateReplay.keys().next().value as string | undefined;
      if (!oldest) break;
      this.evaluateReplay.delete(oldest);
    }
    return promise;
  }

  private finishReplay(
    claims: BrowserAutomationCredentialClaims,
    request: BrowserAutomationRequest,
    response: BrowserAutomationResponse,
  ): Promise<BrowserAutomationResponse> {
    const replayed = { ...response, requestId: request.requestId, sequence: request.sequence };
    return this.finishWithoutDispatch(claims, request, replayed, false);
  }

  private finishWithoutDispatch(
    claims: BrowserAutomationCredentialClaims,
    request: BrowserAutomationRequest,
    response: BrowserAutomationResponse,
    countReliability = true,
  ): Promise<BrowserAutomationResponse> {
    this.recordLifecycle("configuration", claims.providerId, request, undefined, undefined, { outcome: "accepted" });
    this.recordLifecycle("admission", claims.providerId, request, undefined, undefined, { outcome: "accepted" });
    if (countReliability) {
      this.reliability.dispatched = incrementBounded(this.reliability.dispatched);
      this.recordOutcome(response, 0, false);
    }
    this.recordLifecycle("settlement", claims.providerId, request, undefined, undefined, {
      durationMs: 0,
      ...browserAutomationTerminalFields(response),
    });
    this.recordLifecycle("cleanup", claims.providerId, request, undefined, undefined, {
      durationMs: 0,
      outcome: response.ok ? "completed" : "failed",
      settlement: response.ok || response.error.effect !== "unknown" ? "complete" : "unknown",
    });
    return Promise.resolve(response);
  }

  private executeInternal(claims: BrowserAutomationCredentialClaims, input: unknown): Promise<BrowserAutomationResponse> {
    this.pruneExpiredState();
    const parsed = BrowserAutomationRequestSchema().safeParse(input);
    if (!parsed.success) return Promise.reject(new Error("Browser automation request contract is invalid"));
    const request = parsed.data;
    const startedAt = this.now();
    this.recordLifecycle("configuration", claims.providerId, request, undefined, undefined, {
      outcome: "accepted",
    });
    this.recordLifecycle("admission", claims.providerId, request, undefined, undefined, {
      outcome: "accepted",
    });
    this.reliability.dispatched = incrementBounded(this.reliability.dispatched);
    const finishImmediately = (response: BrowserAutomationResponse): Promise<BrowserAutomationResponse> => {
      const durationMs = Math.max(0, this.now() - startedAt);
      this.recordOutcome(response, durationMs, false);
      this.recordLifecycle("settlement", claims.providerId, request, undefined, undefined, {
        durationMs,
        ...browserAutomationTerminalFields(response),
      });
      this.recordLifecycle("cleanup", claims.providerId, request, undefined, undefined, {
        durationMs,
        outcome: response.ok ? "completed" : "failed",
        settlement: response.ok || response.error.effect !== "unknown" ? "complete" : "unknown",
      });
      return Promise.resolve(response);
    };
    const admissionFailure = this.requestAdmissionFailure(claims, request);
    if (admissionFailure) return finishImmediately(admissionFailure);
    const assignment = this.resolveExecutionAssignment(claims, request);
    if (!assignment) return this.executeUnassignedRequest(claims, request, finishImmediately);
    return this.executeAssignedRequest(claims, request, assignment, finishImmediately);
  }

  private requestAdmissionFailure(
    claims: BrowserAutomationCredentialClaims,
    request: BrowserAutomationRequest,
  ): BrowserAutomationResponse | undefined {
    const authorizationFailure = this.requestAuthorizationFailure(claims, request);
    if (authorizationFailure) return authorizationFailure;
    if (request.deadline <= this.now()) {
      return failure(request, "DEADLINE_EXCEEDED", "Browser request deadline has elapsed", true);
    }
    if (this.pending.size < this.maxPendingRequests) return undefined;
    this.reliability.capacityRejected = incrementBounded(this.reliability.capacityRejected);
    return failure(request, "HOST_UNAVAILABLE", "Browser request capacity is exhausted", true);
  }

  private requestAuthorizationFailure(
    claims: BrowserAutomationCredentialClaims,
    request: BrowserAutomationRequest,
  ): BrowserAutomationResponse | undefined {
    if (!this.matchesRequestScope(claims, request)) {
      return failure(request, "FORBIDDEN", "Browser request scope does not match its credential", false);
    }
    if (!isPublicOperation(request.operation) || !claims.allowedOperations.includes(request.operation)) {
      return failure(request, "FORBIDDEN", "Browser operation is not allowed by this credential", false);
    }
    if (request.operation === "evaluate" && claims.permissionCapability !== "privileged") {
      return failure(request, "FORBIDDEN", "Browser evaluation requires privileged permission", false);
    }
    return undefined;
  }

  private matchesRequestScope(
    claims: BrowserAutomationCredentialClaims,
    request: BrowserAutomationRequest,
  ): boolean {
    return request.threadId === claims.threadId &&
      request.workspaceId === claims.workspaceId &&
      request.providerSessionId === claims.providerSessionId &&
      request.providerInstanceId === claims.mcodeSessionId;
  }

  private resolveExecutionAssignment(
    claims: BrowserAutomationCredentialClaims,
    request: BrowserAutomationRequest,
  ): RoutingCandidate | undefined {
    if (request.operation === "open" && request.args.idempotencyKey !== undefined) return undefined;
    if (request.operation === "tabs") return this.resolveTabsAssignment(claims, request);
    // A named read leaves the sticky assignment alone: reading a tab never selects it.
    if (request.operation === "inspect" && request.args.tabId) return this.resolveExplicitTarget(claims, request, request.args.tabId);
    return this.resolveAssignment(claims, request);
  }

  private executeUnassignedRequest(
    claims: BrowserAutomationCredentialClaims,
    request: BrowserAutomationRequest,
    finishImmediately: (response: BrowserAutomationResponse) => Promise<BrowserAutomationResponse>,
  ): Promise<BrowserAutomationResponse> {
    if (request.operation === "open") {
      const host = this.resolveBootstrapHost(claims, request);
      if (host) return this.executeBootstrap(host, claims.providerId, request);
    }
    if (request.operation === "inspect" && request.args.tabId && !this.threadListsTab(claims, request.args.tabId) && this.resolveSelectedHost(claims)) {
      return finishImmediately(unlistedTabFailure(request));
    }
    const code = this.resolveSelectedHost(claims) ? "TAB_UNAVAILABLE" : "HOST_UNAVAILABLE";
    const message = code === "TAB_UNAVAILABLE"
      ? "No authorized visible browser tab is available"
      : "No authorized visible Browser host is available";
    return finishImmediately(failure(request, code, message, true));
  }

  private executeAssignedRequest(
    claims: BrowserAutomationCredentialClaims,
    request: BrowserAutomationRequest,
    assignment: RoutingCandidate,
    finishImmediately: (response: BrowserAutomationResponse) => Promise<BrowserAutomationResponse>,
  ): Promise<BrowserAutomationResponse> {
    const { host, target } = assignment;
    this.sessionHosts.set(sessionRoutingKey(claims.providerId, claims.providerSessionId), host);
    if (!this.supportsOperation(host, request)) {
      return finishImmediately(failure(request, "UNSUPPORTED_OPERATION", "The assigned browser target does not support this operation", false));
    }
    if (host.pending >= host.registration.maxPendingRequests) {
      this.reliability.capacityRejected = incrementBounded(this.reliability.capacityRejected);
      return finishImmediately(failure(request, "HOST_UNAVAILABLE", "The assigned browser target is temporarily at capacity", true));
    }
    const dispatch = BrowserAutomationHostDispatchSchema().parse({
      scope: {
        workspaceId: claims.workspaceId,
        threadId: claims.threadId,
        providerSessionId: claims.providerSessionId,
        providerInstanceId: claims.mcodeSessionId,
      },
      connection: {
        desktopInstanceId: target.desktopInstanceId,
        windowId: target.windowId,
        connectionGeneration: target.connectionGeneration,
        targetGeneration: target.targetGeneration,
        capabilityRevision: host.registration.executorDescriptor.capabilityRevision,
      },
      request,
      target,
    });
    return this.queueDispatch(claims, request, host, target, dispatch, finishImmediately);
  }

  private queueDispatch(
    claims: BrowserAutomationCredentialClaims,
    request: BrowserAutomationRequest,
    host: RegisteredHost,
    target: BrowserAutomationHostDispatchTarget,
    dispatch: BrowserAutomationHostDispatch,
    finishImmediately: (response: BrowserAutomationResponse) => Promise<BrowserAutomationResponse>,
  ): Promise<BrowserAutomationResponse> {
    const key = pendingKey(host, request.requestId, request.sequence);
    if (this.pending.has(key)) {
      return finishImmediately(failure(request, "INVALID_REQUEST", "Browser request correlation is already pending", false));
    }
    return new Promise((resolve) => {
      const timeoutMs = Math.max(1, Math.min(60_000, request.deadline - this.now()));
      const timer = this.schedule(timeoutMs, () => {
        const pending = this.pending.get(key);
        if (!pending) return;
        this.trySend(host.socket, "browserAutomation.cancel", {
          hostId: host.registration.hostId,
          generation: host.generation,
          target,
          requestId: request.requestId,
          sequence: request.sequence,
          reason: "deadline-exceeded",
        });
        this.settle(key, pending, failure(request, "DEADLINE_EXCEEDED", "Browser request timed out", true));
      });
      const pending: PendingRequest = {
        host,
        providerId: claims.providerId,
        request,
        target,
        dispatch,
        resolve,
        timer,
        startedAt: this.now(),
        credentialOperations: claims.allowedOperations,
      };
      this.pending.set(key, pending);
      host.pending++;
      this.recordLifecycle("queueing", claims.providerId, request, host, target, { outcome: "queued" });
      this.sendPendingRequest(key, pending);
    });
  }

  private sendPendingRequest(key: string, pending: PendingRequest): void {
    const preflightError = this.revalidatePendingBeforeSend(pending);
    if (preflightError) return this.settle(key, pending, preflightError);
    const sent = this.trySend(pending.host.socket, "browserAutomation.request", {
      hostId: pending.host.registration.hostId,
      generation: pending.host.generation,
      dispatch: pending.dispatch,
    });
    if (!sent) {
      return this.settle(key, pending, failure(pending.request, "HOST_UNAVAILABLE", "Browser host disconnected before delivery", true));
    }
    this.recordLifecycle("execution", pending.providerId, pending.request, pending.host, pending.target, { outcome: "dispatched" });
    if (requestWaitsForPage(pending.request)) {
      this.recordLifecycle("page-waiting", pending.providerId, pending.request, pending.host, pending.target, { outcome: "waiting" });
    }
  }

  /** Removes a disconnected host and settles all work assigned to it. */
  disconnect(socket: WebSocket): void {
    const host = this.hostsBySocket.get(socket);
    if (!host) return;
    this.hostsBySocket.delete(socket);
    this.cancelHeartbeatExpiry(host);
    for (const [replayKey, record] of this.openReplay) {
      if (record.host === host) this.openReplay.delete(replayKey);
    }
    for (const [key, assigned] of this.assignments) {
      if (assigned.host === host) this.assignments.delete(key);
    }
    for (const [key, sessionHost] of this.sessionHosts) {
      if (sessionHost === host) this.sessionHosts.delete(key);
    }
    for (const [key, pending] of this.pending) {
      if (pending.host === host) {
        this.settle(
          key,
          pending,
          failure(pending.request, "HOST_UNAVAILABLE", "Visible browser host disconnected", true),
        );
      }
    }
  }

  /** Settles all pending work and releases every broker-owned lifecycle resource. */
  shutdown(): void {
    for (const socket of Array.from(this.hostsBySocket.keys())) this.disconnect(socket);
    this.assignments.clear();
    for (const pending of Array.from(this.pending.values())) {
      this.settle(
        pendingKey(pending.host, pending.request.requestId, pending.request.sequence),
        pending,
        failure(pending.request, "HOST_UNAVAILABLE", "Browser automation broker shut down", true),
      );
    }
    this.pending.clear();
    this.actReplay.clear();
    this.evaluateReplay.clear();
    this.browserMutations.clear();
    this.tabsReplay.clear();
    this.sessionHosts.clear();
  }

  /** Returns bounded broker counts for status and tests. */
  status(): { hosts: number; pending: number; assignments: number } {
    this.pruneExpiredState();
    return { hosts: this.hostsBySocket.size, pending: this.pending.size, assignments: this.assignments.size };
  }

  /** Returns a snapshot of bounded reliability counters without page or credential data. */
  reliabilityStatus(): BrowserAutomationReliabilityCounters {
    return {
      ...this.reliability,
      roundTripLatency: summarizeLatency(this.latencySamples),
    };
  }

  /** Returns privacy-safe Browser v2 evidence for health checks and release collection. */
  nightlyEvidenceStatus(): BrowserAutomationNightlyEvidenceReport {
    return this.telemetry.report();
  }

  /** Records MCP routing or receipt delivery with the broker's shared correlation collector. */
  recordMcpLifecycle(
    stage: "mcp-routing" | "receipt-delivery",
    providerId: string,
    request: BrowserAutomationRequest,
    fields: Partial<Pick<BrowserAutomationTelemetryEvent, "durationMs" | "outcome" | "settlement">> = {},
  ): void {
    this.recordLifecycle(stage, providerId, request, undefined, undefined, fields);
  }

  /** Returns the operations both the credential and its selected executor support. */
  availableOperations(
    claims: BrowserAutomationCredentialClaims,
  ): readonly BrowserAutomationPublicOperation[] {
    const host = this.resolveSelectedHost(claims);
    if (!host) return [];
    const descriptorOperations = new Set(host.registration.executorDescriptor.operations);
    const liveCapabilities = new Set(
      host.registration.capabilities
        .filter((capability) => capability.available)
        .map((capability) => capability.operation),
    );
    return claims.allowedOperations.filter((operation) =>
      descriptorOperations.has(operation) &&
      liveCapabilities.has(operation) &&
      (operation !== "evaluate" || (
        claims.permissionCapability === "privileged" &&
        host.registration.runtime === "electron"
      )),
    );
  }

  /** Releases sticky routing state when a provider session closes or rotates credentials. */
  releaseProviderSession(
    providerId: string,
    providerSessionId: string,
    reason: BrowserAutomationSessionReleaseReason = "credential-revoked",
  ): number {
    const sessionKey = sessionRoutingKey(providerId, providerSessionId);
    this.releaseSessionHost(sessionKey, providerSessionId, reason);
    const removed = this.removeSessionAssignments(providerId, providerSessionId);
    this.cancelSessionRequests(providerId, providerSessionId);
    this.removeSessionReplayEntries(this.openReplay, providerId, providerSessionId);
    this.removeSessionReplayEntries(this.actReplay, providerId, providerSessionId);
    this.removeSessionReplayEntries(this.evaluateReplay, providerId, providerSessionId);
    this.removeSessionReplayEntries(this.tabsReplay, providerId, providerSessionId);
    this.browserMutations.delete(sessionKey);
    return removed;
  }

  private releaseSessionHost(
    sessionKey: string,
    providerSessionId: string,
    reason: BrowserAutomationSessionReleaseReason,
  ): void {
    const host = this.sessionHosts.get(sessionKey);
    if (!host) return;
    this.trySend(host.socket, "browserAutomation.sessionRelease", {
      hostId: host.registration.hostId,
      generation: host.generation,
      providerSessionId,
      reason,
    });
    this.sessionHosts.delete(sessionKey);
  }

  private removeSessionAssignments(providerId: string, providerSessionId: string): number {
    let removed = 0;
    for (const key of this.assignments.keys()) {
      if (!this.keyBelongsToSession(key, providerId, providerSessionId)) continue;
      this.assignments.delete(key);
      removed++;
    }
    return removed;
  }

  private cancelSessionRequests(providerId: string, providerSessionId: string): void {
    for (const [key, pending] of this.pending) {
      if (pending.providerId !== providerId || pending.request.providerSessionId !== providerSessionId) continue;
      this.trySend(pending.host.socket, "browserAutomation.cancel", {
        hostId: pending.host.registration.hostId,
        generation: pending.host.generation,
        ...(pending.target ? { target: pending.target } : {}),
        requestId: pending.request.requestId,
        sequence: pending.request.sequence,
        reason: "client-disconnected",
      });
      this.settle(
        key,
        pending,
        failure(pending.request, "OPERATION_CANCELLED", "Browser credential was revoked", false),
      );
    }
  }

  private removeSessionReplayEntries<T>(entries: Map<string, T>, providerId: string, providerSessionId: string): void {
    for (const key of entries.keys()) {
      if (this.keyBelongsToSession(key, providerId, providerSessionId)) entries.delete(key);
    }
  }

  private keyBelongsToSession(key: string, providerId: string, providerSessionId: string): boolean {
    const [keyProviderId, keyProviderSessionId] = JSON.parse(key) as string[];
    return keyProviderId === providerId && keyProviderSessionId === providerSessionId;
  }

  /** Prunes expired hosts and sticky assignments at an explicit lifecycle checkpoint. */
  sweep(): void {
    this.pruneExpiredState();
  }

  private requireHost(socket: WebSocket, hostId: string, generation: number): RegisteredHost {
    const host = this.hostsBySocket.get(socket);
    if (!host || host.registration.hostId !== hostId || host.generation !== generation) {
      throw new Error("Browser automation host registration is stale or invalid");
    }
    return host;
  }

  private resolveAssignment(
    claims: BrowserAutomationCredentialClaims,
    request: BrowserAutomationRequest,
  ): RoutingCandidate | undefined {
    const key = assignmentKey(claims);
    const assigned = this.assignments.get(key);
    const assignedTarget = assigned?.host.targets.get(assigned.targetKey);
    if (assigned && assignedTarget && this.matchesScope(assigned.host, claims)) {
      assigned.lastUsedAt = this.now();
      return { host: assigned.host, target: assignedTarget };
    }
    this.assignments.delete(key);
    const candidates = [...this.hostsBySocket.values()]
      .filter((host) => this.canAccept(host, claims, request))
      .flatMap((host) => [...host.targets.values()]
        .filter((target) => target.threadId === claims.threadId)
        .map((target) => ({ host, target })))
      .sort(compareRoutingCandidates);
    const selected = candidates[0];
    if (selected) {
      while (this.assignments.size >= this.maxAssignments) this.evictOldestAssignment();
      this.assignments.set(key, {
        host: selected.host,
        targetKey: targetKey(selected.target),
        lastUsedAt: this.now(),
      });
    }
    return selected;
  }

  private resolveSelectedHost(
    claims: BrowserAutomationCredentialClaims,
  ): RegisteredHost | undefined {
    const key = assignmentKey(claims);
    const assigned = this.assignments.get(key);
    if (assigned) {
      const assignedTarget = assigned.host.targets.get(assigned.targetKey);
      if (assignedTarget && this.matchesScope(assigned.host, claims)) {
        assigned.lastUsedAt = this.now();
        return assigned.host;
      }
      this.assignments.delete(key);
    }
    return [...this.hostsBySocket.values()]
      .filter((host) => this.matchesScope(host, claims))
      .map((host) => ({
        host,
        target: [...host.targets.values()].find((target) => target.threadId === claims.threadId),
      }))
      .sort(compareSelectedHosts)[0]?.host;
  }

  private resolveTabsAssignment(
    claims: BrowserAutomationCredentialClaims,
    request: Extract<BrowserAutomationRequest, { operation: "tabs" }>,
  ): RoutingCandidate | undefined {
    const action = request.args.action;
    const assigned = this.assignments.get(assignmentKey(claims));
    if (action !== "select" && action !== "claim" && assigned) {
      const assignedTarget = assigned.host.targets.get(assigned.targetKey);
      if (assignedTarget && this.matchesScope(assigned.host, claims)) {
        assigned.lastUsedAt = this.now();
        return { host: assigned.host, target: assignedTarget };
      }
      this.assignments.delete(assignmentKey(claims));
    }
    const requestedTabId = "tabId" in request.args ? request.args.tabId : undefined;
    if (!requestedTabId) return undefined;
    return this.resolveExplicitTarget(claims, request, requestedTabId);
  }

  private resolveExplicitTarget(
    claims: BrowserAutomationCredentialClaims,
    request: BrowserAutomationRequest,
    tabId: string,
  ): RoutingCandidate | undefined {
    const sessionHost = this.sessionHosts.get(sessionRoutingKey(claims.providerId, claims.providerSessionId));
    const candidates = [...this.hostsBySocket.values()]
      .filter((host) => !sessionHost || host === sessionHost)
      .filter((host) => this.canAccept(host, claims, request))
      .flatMap((host) => [...host.targets.values()]
        .filter((target) => target.threadId === claims.threadId && target.tabId === tabId)
        .map((target) => ({ host, target })))
      .sort(compareRoutingCandidates);
    return candidates[0];
  }

  /** Whether any host in scope lists the tab, busy or not, so a busy host is not reported as a missing tab. */
  private threadListsTab(claims: BrowserAutomationCredentialClaims, tabId: string): boolean {
    return [...this.hostsBySocket.values()].some((host) => this.matchesScope(host, claims) &&
      [...host.targets.values()].some((target) => target.threadId === claims.threadId && target.tabId === tabId));
  }

  private canAccept(
    host: RegisteredHost,
    claims: BrowserAutomationCredentialClaims,
    request: BrowserAutomationRequest,
  ): boolean {
    return (
      this.matchesScope(host, claims) &&
      host.pending < host.registration.maxPendingRequests &&
      this.supportsOperation(host, request)
    );
  }

  private matchesScope(host: RegisteredHost, claims: BrowserAutomationCredentialClaims): boolean {
    return host.registration.worktreeIdentity === claims.worktreeIdentity &&
      host.registration.workspaceIds.includes(claims.workspaceId);
  }

  private supportsOperation(host: RegisteredHost, request: BrowserAutomationRequest): boolean {
    const descriptor = host.registration.executorDescriptor;
    if (request.operation === "evaluate" && host.registration.runtime !== "electron") return false;
    if (!descriptor.operations.some((operation) => operation === request.operation)) return false;
    return host.registration.capabilities.some(
      (capability) => capability.operation === request.operation && capability.available,
    );
  }

  private revalidatePendingBeforeSend(pending: PendingRequest): BrowserAutomationResponse | null {
    return this.hostDeliveryError(pending)
      ?? this.credentialDeliveryError(pending)
      ?? this.capabilityDeliveryError(pending)
      ?? this.targetDeliveryError(pending);
  }

  private hostDeliveryError(pending: PendingRequest): BrowserAutomationResponse | null {
    if (this.hostsBySocket.get(pending.host.socket) === pending.host) return null;
    return failure(pending.request, "HOST_UNAVAILABLE", "Browser host changed before delivery", true);
  }

  private credentialDeliveryError(pending: PendingRequest): BrowserAutomationResponse | null {
    if (!isPublicOperation(pending.request.operation) || !pending.credentialOperations.includes(pending.request.operation)) {
      return failure(pending.request, "FORBIDDEN", "Browser operation is no longer allowed by this credential", false);
    }
    if (pending.request.deadline <= this.now()) {
      return failure(pending.request, "DEADLINE_EXCEEDED", "Browser request deadline has elapsed", true);
    }
    return null;
  }

  private capabilityDeliveryError(pending: PendingRequest): BrowserAutomationResponse | null {
    if (pending.dispatch && pending.dispatch.connection.capabilityRevision !== pending.host.registration.executorDescriptor.capabilityRevision) {
      return failure(pending.request, "CAPABILITY_CHANGED", "Browser executor capabilities changed; inspect before retrying", false);
    }
    if (!this.supportsOperation(pending.host, pending.request)) {
      return failure(pending.request, "CAPABILITY_CHANGED", "Browser executor capabilities changed; inspect before retrying", false);
    }
    return null;
  }

  private targetDeliveryError(pending: PendingRequest): BrowserAutomationResponse | null {
    if (pending.request.operation !== "inspect" && userHeldTarget(pending.host, pending.request.threadId)) {
      return failure(pending.request, "HUMAN_INTERRUPTED", "The user has control of the Browser until Hand back", true);
    }
    if (!pending.target) return null;
    const currentTarget = pending.host.targets.get(targetKey(pending.target));
    if (!currentTarget) return failure(pending.request, "TAB_UNAVAILABLE", "Browser target changed before delivery", true);
    if (!targetsMatch(currentTarget, pending.target)) {
      return failure(pending.request, "STALE_TARGET_GENERATION", "Browser target changed before delivery", true);
    }
    if (this.controllerChanged(currentTarget, pending.target)) {
      return failure(pending.request, "HUMAN_INTERRUPTED", "Browser controller changed before delivery", true);
    }
    return null;
  }

  private controllerChanged(
    currentTarget: BrowserAutomationHostDispatchTarget,
    pendingTarget: BrowserAutomationHostDispatchTarget,
  ): boolean {
    return currentTarget.controller?.controller !== pendingTarget.controller?.controller
      || currentTarget.controller?.controlEpoch !== pendingTarget.controller?.controlEpoch;
  }

  private resolveBootstrapHost(
    claims: BrowserAutomationCredentialClaims,
    request: BrowserAutomationRequest,
  ): RegisteredHost | undefined {
    const sessionHost = this.sessionHosts.get(sessionRoutingKey(claims.providerId, claims.providerSessionId));
    if (sessionHost && this.hostsBySocket.get(sessionHost.socket) === sessionHost && this.canAccept(sessionHost, claims, request)) {
      return sessionHost;
    }
    return [...this.hostsBySocket.values()]
      .filter((host) => this.canAccept(host, claims, request))
      .sort((left, right) => left.pending - right.pending || left.generation - right.generation)[0];
  }

  private executeBootstrap(
    host: RegisteredHost,
    providerId: string,
    request: BrowserAutomationRequest,
  ): Promise<BrowserAutomationResponse> {
    this.sessionHosts.set(sessionRoutingKey(providerId, request.providerSessionId), host);
    const key = pendingKey(host, request.requestId, request.sequence);
    if (this.pending.has(key)) {
      const response = failure(request, "INVALID_REQUEST", "Browser request correlation is already pending", false);
      this.recordOutcome(response, 0, false);
      return Promise.resolve(response);
    }
    return new Promise((resolve) => {
      const timeoutMs = Math.max(1, Math.min(60_000, request.deadline - this.now()));
      const timer = this.schedule(timeoutMs, () => {
        const pending = this.pending.get(key);
        if (!pending) return;
        this.trySend(host.socket, "browserAutomation.cancel", {
          hostId: host.registration.hostId,
          generation: host.generation,
          requestId: request.requestId,
          sequence: request.sequence,
          reason: "deadline-exceeded",
        });
        this.settle(key, pending, failure(request, "DEADLINE_EXCEEDED", "Browser request timed out", true));
      });
      const pending: PendingRequest = { host, providerId, request, resolve, timer, startedAt: this.now(), credentialOperations: [request.operation as BrowserAutomationPublicOperation] };
      this.pending.set(key, pending);
      host.pending++;
      this.recordLifecycle("queueing", providerId, request, host, undefined, { outcome: "queued" });
      const preflightError = this.revalidatePendingBeforeSend(pending);
      if (preflightError) {
        this.settle(key, pending, preflightError);
        return;
      }
      const sent = this.trySend(host.socket, "browserAutomation.bootstrap", {
        hostId: host.registration.hostId,
        generation: host.generation,
        request,
      });
      if (!sent) {
        this.settle(key, pending, failure(request, "HOST_UNAVAILABLE", "Browser host disconnected before delivery", true));
        return;
      }
      this.recordLifecycle("execution", providerId, request, host, undefined, { outcome: "dispatched" });
    });
  }

  private settle(key: string, pending: PendingRequest, response: BrowserAutomationResponse): void {
    if (!this.pending.delete(key)) return;
    pending.timer();
    pending.host.pending = Math.max(0, pending.host.pending - 1);
    const boundedResponse = response;
    const latencyMs = Math.max(0, this.now() - pending.startedAt);
    this.recordOutcome(boundedResponse, latencyMs);
    this.recordLifecycle("settlement", pending.providerId, pending.request, pending.host, pending.target, {
      durationMs: latencyMs,
      ...browserAutomationTerminalFields(boundedResponse),
    });
    this.recordLifecycle("cleanup", pending.providerId, pending.request, pending.host, pending.target, {
      durationMs: latencyMs,
      outcome: boundedResponse.ok ? "completed" : "failed",
      settlement: boundedResponse.ok || boundedResponse.error.effect !== "unknown" ? "complete" : "unknown",
    });
    pending.resolve(boundedResponse);
  }

  private updateTabsAssignment(
    pending: PendingRequest,
    result: Extract<BrowserAutomationResponse, { ok: true }>['result'] & { operation: "tabs" },
    responseTarget: BrowserAutomationHostDispatchTarget | undefined,
  ): void {
    const key = assignmentKeyParts(
      pending.providerId,
      pending.request.providerSessionId,
      pending.host.registration.worktreeIdentity,
      pending.request.workspaceId,
      pending.request.threadId,
    );
    const target = this.recordTabsResponseTarget(pending, responseTarget);
    if (this.isTabsSelection(result)) {
      this.updateSelectedTabsAssignment(key, pending, result.currentTabId, target);
      return;
    }
    this.updateCurrentTabsAssignment(key, pending, result.currentTabId, target);
  }

  private recordTabsResponseTarget(
    pending: PendingRequest,
    responseTarget: BrowserAutomationHostDispatchTarget | undefined,
  ): BrowserAutomationHostDispatchTarget | undefined {
    const target = responseTarget ?? pending.target;
    if (target && pending.host.targets.has(targetKey(target))) {
      pending.host.targets.set(targetKey(target), target);
    }
    return target;
  }

  private isTabsSelection(
    result: Extract<BrowserAutomationResponse, { ok: true }>['result'] & { operation: "tabs" },
  ): boolean {
    return result.action === "select" || result.action === "claim";
  }

  private updateSelectedTabsAssignment(
    key: string,
    pending: PendingRequest,
    currentTabId: string | undefined,
    responseTarget: BrowserAutomationHostDispatchTarget | undefined,
  ): void {
    const target = currentTabId
      ? this.currentTabsTarget(pending, currentTabId, responseTarget)
      : responseTarget;
    this.storeOrClearAssignment(key, pending.host, target);
  }

  private updateCurrentTabsAssignment(
    key: string,
    pending: PendingRequest,
    currentTabId: string | undefined,
    responseTarget: BrowserAutomationHostDispatchTarget | undefined,
  ): void {
    if (!currentTabId) {
      this.assignments.delete(key);
      return;
    }
    this.storeOrClearAssignment(key, pending.host, this.currentTabsTarget(pending, currentTabId, responseTarget));
  }

  private currentTabsTarget(
    pending: PendingRequest,
    tabId: string,
    responseTarget: BrowserAutomationHostDispatchTarget | undefined,
  ): BrowserAutomationHostDispatchTarget | undefined {
    return pending.host.targets.get(JSON.stringify([pending.request.threadId, tabId]))
      ?? (responseTarget?.tabId === tabId ? responseTarget : undefined);
  }

  private storeOrClearAssignment(
    key: string,
    host: RegisteredHost,
    target: BrowserAutomationHostDispatchTarget | undefined,
  ): void {
    if (!target) {
      this.assignments.delete(key);
      return;
    }
    this.storeAssignment(key, host, target);
  }

  private isTabsResponseTarget(
    pending: PendingRequest,
    responseTarget: BrowserAutomationHostDispatchTarget,
  ): boolean {
    if (pending.request.operation !== "tabs") return false;
    if (
      responseTarget.desktopInstanceId !== pending.host.registration.desktopInstanceId ||
      responseTarget.connectionGeneration !== pending.host.generation ||
      responseTarget.threadId !== pending.request.threadId
    ) return false;
    const advertised = pending.host.targets.get(targetKey(responseTarget));
    return advertised !== undefined && targetsMatch(advertised, responseTarget);
  }

  private storeAssignment(
    key: string,
    host: RegisteredHost,
    target: BrowserAutomationHostDispatchTarget,
  ): void {
    while (this.assignments.size >= this.maxAssignments && !this.assignments.has(key)) this.evictOldestAssignment();
    this.assignments.set(key, { host, targetKey: targetKey(target), lastUsedAt: this.now() });
  }

  private recordOutcome(response: BrowserAutomationResponse, latencyMs: number, recordLatency = true): void {
    this.reliability.latencyTotalMs = incrementBounded(this.reliability.latencyTotalMs, latencyMs);
    this.reliability.latencyMaxMs = Math.max(this.reliability.latencyMaxMs, latencyMs);
    if (recordLatency) this.recordLatencySample(latencyMs);
    if (response.ok) {
      this.reliability.succeeded = incrementBounded(this.reliability.succeeded);
      if (responseWasTruncated(response)) {
        this.reliability.truncated = incrementBounded(this.reliability.truncated);
      }
    } else {
      this.reliability.failed = incrementBounded(this.reliability.failed);
      if (response.error.code === "DEADLINE_EXCEEDED") {
        this.reliability.timedOut = incrementBounded(this.reliability.timedOut);
      }
      if (response.error.code === "HUMAN_INTERRUPTED" || response.error.code === "OPERATION_CANCELLED") {
        this.reliability.interrupted = incrementBounded(this.reliability.interrupted);
      }
      if (response.error.code === "HOST_UNAVAILABLE" || response.error.code === "TAB_UNAVAILABLE") {
        this.reliability.hostLosses = incrementBounded(this.reliability.hostLosses);
      }
    }
  }

  private recordLatencySample(latencyMs: number): void {
    if (!Number.isFinite(latencyMs)) return;
    const bounded = Math.min(MAX_LATENCY_SAMPLE_MS, Math.max(0, latencyMs));
    if (this.latencySamples.length < this.maxLatencySamples) {
      this.latencySamples.push(bounded);
      return;
    }
    this.latencySamples[this.latencySampleCursor] = bounded;
    this.latencySampleCursor = (this.latencySampleCursor + 1) % this.maxLatencySamples;
  }

  private recordLifecycle(
    stage: BrowserAutomationTelemetryStage,
    providerId: string,
    request: BrowserAutomationRequest,
    host: RegisteredHost | undefined,
    target: BrowserAutomationHostDispatchTarget | undefined,
    fields: Partial<Omit<BrowserAutomationTelemetryEvent,
      "timestampMs" | "correlationId" | "stage" | "provider" | "operation" | "contractVersion" | "runtime" |
      "capabilityRevision" | "connectionGeneration" | "targetGeneration"
    >>,
  ): void {
    this.telemetry.record({
      timestampMs: this.now(),
      correlationId: request.requestId,
      stage,
      provider: providerId,
      operation: request.operation as BrowserAutomationOperation,
      contractVersion: request.contractVersion,
      ...(host ? {
        runtime: host.registration.runtime,
        capabilityRevision: host.registration.executorDescriptor.capabilityRevision,
        connectionGeneration: host.generation,
      } : {}),
      ...(target ? { targetGeneration: target.targetGeneration } : {}),
      ...fields,
    });
  }

  private adoptBootstrapTarget(
    pending: PendingRequest,
    target: BrowserAutomationHostDispatchTarget,
  ): string | null {
    const host = pending.host;
    const key = targetKey(target);
    const targetError = this.bootstrapTargetError(pending, target, key);
    if (targetError) return targetError;
    this.replaceBootstrapTarget(host, key, target);
    this.storeBootstrapAssignment(pending, key);
    pending.target = target;
    return null;
  }

  private bootstrapTargetError(
    pending: PendingRequest,
    target: BrowserAutomationHostDispatchTarget,
    key: string,
  ): string | null {
    if (!this.matchesBootstrapTarget(pending, target)) {
      return "Browser bootstrap target identity does not match its authorized request";
    }
    const prior = pending.host.targetGenerationTombstones.get(key);
    if (prior && this.isStaleTargetGeneration(target, prior)) return "Browser bootstrap target generation is stale";
    if (!this.canAdoptBootstrapTarget(pending.host, key)) return "Browser automation target capacity is exhausted";
    return null;
  }

  private matchesBootstrapTarget(
    pending: PendingRequest,
    target: BrowserAutomationHostDispatchTarget,
  ): boolean {
    return target.desktopInstanceId === pending.host.registration.desktopInstanceId &&
      target.connectionGeneration === pending.host.generation &&
      target.threadId === pending.request.threadId;
  }

  private canAdoptBootstrapTarget(host: RegisteredHost, key: string): boolean {
    if (host.targets.has(key)) return true;
    const retainedTargets = Array.from(this.hostsBySocket.values())
      .reduce((count, candidate) => count + candidate.targets.size, 0);
    return host.targets.size < 64 && retainedTargets < this.maxTargets;
  }

  private replaceBootstrapTarget(
    host: RegisteredHost,
    key: string,
    target: BrowserAutomationHostDispatchTarget,
  ): void {
    const existing = host.targets.get(key);
    if (existing && !targetsMatch(existing, target)) this.invalidateTarget(host, key);
    host.targets.set(key, target);
    this.rememberBootstrapTargetGeneration(host, key, target);
  }

  private rememberBootstrapTargetGeneration(
    host: RegisteredHost,
    key: string,
    target: BrowserAutomationHostDispatchTarget,
  ): void {
    host.targetGenerationTombstones.delete(key);
    host.targetGenerationTombstones.set(key, {
      generation: target.targetGeneration,
      windowId: target.windowId,
    });
    this.trimTargetTombstones(host, host.targets);
  }

  private storeBootstrapAssignment(pending: PendingRequest, targetKeyValue: string): void {
    const host = pending.host;
    while (this.assignments.size >= this.maxAssignments) this.evictOldestAssignment();
    this.assignments.set(
      assignmentKeyParts(
        pending.providerId,
        pending.request.providerSessionId,
        host.registration.worktreeIdentity,
        pending.request.workspaceId,
        pending.request.threadId,
      ),
      { host, targetKey: targetKeyValue, lastUsedAt: this.now() },
    );
  }

  private invalidateTarget(
    host: RegisteredHost,
    removedTargetKey: string,
    preserveTargetTransition = false,
  ): void {
    this.removeOpenReplayForTarget(host, removedTargetKey);
    this.removeAssignmentsForTarget(host, removedTargetKey);
    this.cancelInvalidatedTargetRequests(host, removedTargetKey, preserveTargetTransition);
  }

  private removeOpenReplayForTarget(host: RegisteredHost, removedTargetKey: string): void {
    for (const [replayKey, record] of this.openReplay) {
      if (record.host === host && record.target && targetKey(record.target) === removedTargetKey) {
        this.openReplay.delete(replayKey);
      }
    }
  }

  private removeAssignmentsForTarget(host: RegisteredHost, removedTargetKey: string): void {
    for (const [key, assignment] of this.assignments) {
      if (assignment.host === host && assignment.targetKey === removedTargetKey) this.assignments.delete(key);
    }
  }

  private cancelInvalidatedTargetRequests(
    host: RegisteredHost,
    removedTargetKey: string,
    preserveTargetTransition: boolean,
  ): void {
    for (const [key, pending] of this.pending) {
      if (!this.pendingUsesTarget(pending, host, removedTargetKey)) continue;
      if (this.preserveInvalidatedRequest(pending, preserveTargetTransition)) continue;
      this.settle(
        key,
        pending,
        failure(pending.request, "TAB_UNAVAILABLE", "Visible browser target was removed or replaced", true),
      );
    }
  }

  private pendingUsesTarget(pending: PendingRequest, host: RegisteredHost, targetKeyValue: string): boolean {
    return pending.host === host && pending.target !== undefined && targetKey(pending.target) === targetKeyValue;
  }

  private preserveInvalidatedRequest(pending: PendingRequest, preserveTargetTransition: boolean): boolean {
    if (this.removesOwnTarget(pending.request)) return true;
    return preserveTargetTransition && this.movesToReplacementTarget(pending.request);
  }

  private removesOwnTarget(request: BrowserAutomationRequest): boolean {
    if (request.operation !== "tabs") return false;
    return request.args.action === "close" || request.args.action === "finalize";
  }

  private movesToReplacementTarget(request: BrowserAutomationRequest): boolean {
    return request.operation === "open" || request.operation === "navigate";
  }

  private trySend(
    socket: WebSocket,
    channel: "browserAutomation.bootstrap" | "browserAutomation.request" | "browserAutomation.cancel" | "browserAutomation.sessionRelease",
    data: unknown,
  ): boolean {
    try {
      return this.send(socket, channel, data);
    } catch {
      return false;
    }
  }

  private cancelHeartbeatExpiry(host: RegisteredHost): void {
    host.heartbeatTimer?.();
  }

  private scheduleHeartbeatExpiry(host: RegisteredHost): () => void {
    return this.schedule(this.hostHeartbeatTimeoutMs, () => {
      const current = this.hostsBySocket.get(host.socket);
      if (current !== host) return;
      if (this.now() - host.lastHeartbeatAt >= this.hostHeartbeatTimeoutMs) {
        this.disconnect(host.socket);
        return;
      }
      host.heartbeatTimer = this.scheduleHeartbeatExpiry(host);
    });
  }

  private pruneExpiredState(): void {
    const now = this.now();
    for (const host of Array.from(this.hostsBySocket.values())) {
      if (now - host.lastHeartbeatAt >= this.hostHeartbeatTimeoutMs) this.disconnect(host.socket);
    }
    for (const [key, assignment] of this.assignments) {
      if (now - assignment.lastUsedAt >= this.assignmentTtlMs) this.assignments.delete(key);
    }
  }

  private evictOldestAssignment(): void {
    let oldest: [string, { host: RegisteredHost; targetKey: string; lastUsedAt: number }] | undefined;
    for (const entry of this.assignments) {
      if (!oldest || entry[1].lastUsedAt < oldest[1].lastUsedAt) oldest = entry;
    }
    if (oldest) this.assignments.delete(oldest[0]);
  }
}

/** The single scoped browser broker shared by RPC, provider and disconnect boundaries. */
export class BrowserAutomationEffects extends Context.Service<BrowserAutomationEffects, BrowserAutomationBroker>()("@mcode/server/BrowserAutomation") {}
