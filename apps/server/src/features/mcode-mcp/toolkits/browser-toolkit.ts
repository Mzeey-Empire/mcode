import * as NodeCrypto from "node:crypto";
import { Effect, Exit } from "effect";
import type { AbortableBoundaryRunner } from "@mcode/shared/effect";
import { runToolkitEffect, toolkitAttempt, toolkitExternal } from "./toolkit-effect.js";
import { BROWSER_AUTOMATION_CONTRACT_VERSION, BROWSER_AUTOMATION_MAX_RESULT_BYTES, BROWSER_AUTOMATION_OPERATION_METADATA, BROWSER_V2_CORE_OPERATIONS, BrowserAutomationRequestSchema, type BrowserAutomationError, type BrowserAutomationPublicOperation, type BrowserAutomationRequest, type BrowserAutomationResponse, type BrowserAutomationResult } from "@mcode/contracts/models/browser-automation";
import { ErrorCode, McpError, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type {
  BrowserAutomationBroker,
  BrowserAutomationCredentialClaims,
  BrowserAutomationSessionLease,
} from "../../browser-automation/index.js";
import {
  defineToolkit,
  type McodeTool,
  type McodeToolCall,
  type McodeToolkit,
} from "../mcode-toolkit.js";
import type { McodeSession } from "../mcode-session-authority.js";
import {
  EMPTY_BROWSER_TOOL_LEDGER,
  advanceBrowserToolLedger,
  projectBrowserToolResult,
  translateBrowserToolArgs,
  type BrowserToolLedger,
} from "./browser-tool-refs.js";
import { browserInputSchema, browserToolDescription } from "./browser-tool-schemas.js";

const OPERATIONS = [...BROWSER_V2_CORE_OPERATIONS, "evaluate" as const];
const REQUEST_DEADLINE_MS = 60_000;

/** Dependencies for the Browser toolkit. */
export interface BrowserToolkitOptions {
  lease: Pick<BrowserAutomationSessionLease, "claimsFor">;
  broker: Pick<
    BrowserAutomationBroker,
    "execute" | "availableOperations" | "cancelFromProvider" | "recordMcpLifecycle"
  >;
  now?: () => number;
  maxSequenceEntries?: number;
  sequenceTtlMs?: number;
  effectRunner?: Pick<AbortableBoundaryRunner<never>, "runWithSignal">;
}

interface BrowserGrant {
  claims: BrowserAutomationCredentialClaims;
  listed: ReadonlySet<BrowserAutomationPublicOperation>;
}

/** The internal arguments a mutation was sent with, kept to recognize a redelivery. */
interface DeliveredMutation {
  toolCallId: string;
  fingerprint: string;
  args: Record<string, unknown>;
  expectedControlEpoch: number;
  deliveredAt: number;
}

interface CredentialState {
  sequence: number;
  lastUsedAt: number;
  ledger: BrowserToolLedger;
  lastMutation?: DeliveredMutation;
}

type PreparedCall =
  | { kind: "request"; request: BrowserAutomationRequest; redelivered: boolean }
  | { kind: "refused"; result: CallToolResult };

interface ActiveCall {
  claims: BrowserAutomationCredentialClaims;
  requestId: string;
  sequence: number;
}

type BrowserScreenshot = NonNullable<Extract<BrowserAutomationResult, { operation: "inspect" }>["screenshot"]>;

function forbidden(message: string): McpError {
  return new McpError(-32003, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mcpContent(result: BrowserAutomationResponse, snapshotId: number | undefined): CallToolResult["content"] {
  if (!result.ok) return [{ type: "text", text: JSON.stringify(result.error) }];
  const projected = projectBrowserToolResult(result.result, snapshotId);
  const screenshot = screenshotOf(result.result);
  if (!screenshot) return [{ type: "text", text: JSON.stringify(projected) }];
  const { dataBase64, ...metadata } = screenshot;
  return [
    { type: "text", text: JSON.stringify({ ...projected, screenshot: metadata }) },
    { type: "image", data: dataBase64, mimeType: screenshot.mediaType },
  ];
}

function refusal(error: BrowserAutomationError): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(error) }], isError: true };
}

const MUTATIONS: ReadonlySet<BrowserAutomationPublicOperation> = new Set(["open", "act", "tabs", "evaluate"]);

function screenshotOf(result: BrowserAutomationResult): BrowserScreenshot | undefined {
  return result.operation === "inspect" ? result.screenshot : undefined;
}

/**
 * Serves the visible-Browser tools on the `mcode` MCP server. It owns the
 * per-credential request sequences, the ledger that fills internal fields the
 * model never sends, and the in-flight calls that bound them.
 */
export class BrowserToolkit implements McodeToolkit {
  readonly name = "browser";
  private readonly lease: BrowserToolkitOptions["lease"];
  private readonly broker: BrowserToolkitOptions["broker"];
  private readonly effectRunner: BrowserToolkitOptions["effectRunner"];
  private readonly now: () => number;
  private readonly maxSequenceEntries: number;
  private readonly sequenceTtlMs: number;
  private readonly credentials = new Map<string, CredentialState>();
  private snapshotCounter = 0;
  private readonly activeCalls = new Map<string, ActiveCall>();
  private readonly toolkit: McodeToolkit;

  constructor(options: BrowserToolkitOptions) {
    this.lease = options.lease;
    this.broker = options.broker;
    this.effectRunner = options.effectRunner;
    this.now = options.now ?? Date.now;
    this.maxSequenceEntries = options.maxSequenceEntries ?? 256;
    this.sequenceTtlMs = options.sequenceTtlMs ?? 30 * 60_000;
    if (!Number.isInteger(this.maxSequenceEntries) || this.maxSequenceEntries < 1 || this.maxSequenceEntries > 4_096) {
      throw new Error("Browser MCP sequence capacity is invalid");
    }
    if (!Number.isInteger(this.sequenceTtlMs) || this.sequenceTtlMs < 1_000 || this.sequenceTtlMs > 24 * 60 * 60_000) {
      throw new Error("Browser MCP sequence TTL is invalid");
    }
    this.toolkit = defineToolkit<BrowserGrant>({
      name: this.name,
      grant: (session) => this.grant(session),
      tools: OPERATIONS.map((operation) => this.tool(operation)),
    });
  }

  bind(session: McodeSession): ReturnType<McodeToolkit["bind"]> {
    return this.toolkit.bind(session);
  }

  /** Releases per-credential sequence and ledger state when a credential is revoked. */
  releaseCredential(credentialId: string): boolean {
    let removed = this.credentials.delete(credentialId);
    for (const [key, call] of this.activeCalls) {
      if (call.claims.credentialId !== credentialId) continue;
      this.activeCalls.delete(key);
      removed = true;
    }
    return removed;
  }

  /** Prunes expired per-credential sequence state at an explicit lifecycle checkpoint. */
  sweep(): void {
    const now = this.now();
    for (const [credentialId, state] of this.credentials) {
      if (now - state.lastUsedAt >= this.sequenceTtlMs) this.credentials.delete(credentialId);
    }
  }

  private grant(session: McodeSession): BrowserGrant | null {
    const claims = this.lease.claimsFor(session.providerId, session.sessionId);
    if (!claims) return null;
    return { claims, listed: new Set(this.discoverableOperations(claims)) };
  }

  /** Core tools stay discoverable during transient unavailability; negotiated extras follow. */
  private discoverableOperations(
    claims: BrowserAutomationCredentialClaims,
  ): readonly BrowserAutomationPublicOperation[] {
    const core = BROWSER_V2_CORE_OPERATIONS.filter((operation) => claims.allowedOperations.includes(operation));
    const negotiated = this.broker.availableOperations(claims);
    return [...core, ...negotiated.filter((operation) => !core.some((coreOperation) => coreOperation === operation))];
  }

  private tool(operation: BrowserAutomationPublicOperation): McodeTool<BrowserGrant> {
    const metadata = BROWSER_AUTOMATION_OPERATION_METADATA[operation];
    return {
      name: metadata.mcpName,
      description: browserToolDescription(operation),
      inputSchema: browserInputSchema(operation),
      annotations: {
        readOnlyHint: metadata.annotations.readOnly,
        destructiveHint: metadata.annotations.destructive,
        idempotentHint: metadata.annotations.idempotent,
        openWorldHint: metadata.annotations.openWorld,
      },
      listed: (grant) => grant.listed.has(operation),
      call: (args, grant, call) => this.callOperation(operation, args, grant.claims, call),
    };
  }

  /** Calls are gated by the credential's operations, not by live negotiation. */
  private async callOperation(
    operation: BrowserAutomationPublicOperation,
    args: unknown,
    claims: BrowserAutomationCredentialClaims,
    call: McodeToolCall,
  ): Promise<CallToolResult> {
    if (!claims.allowedOperations.includes(operation)) throw forbidden("Browser operation is forbidden");
    if (operation === "evaluate" && claims.permissionCapability !== "privileged") {
      throw forbidden("Browser evaluation is forbidden");
    }
    const state = this.credentialState(claims.credentialId);
    const prepared = this.prepareCall(claims, state, operation, isRecord(args) ? args : {}, call.toolCallId);
    if (prepared.kind === "refused") return prepared.result;
    const result = await this.executeToolCall(claims, call, prepared.request);
    const snapshotId = this.snapshotIdFor(result);
    if (!prepared.redelivered) {
      state.ledger = advanceBrowserToolLedger(state.ledger, prepared.request, result, snapshotId);
    }
    const toolResult: CallToolResult = { content: mcpContent(result, snapshotId), isError: !result.ok };
    if (Buffer.byteLength(JSON.stringify(toolResult)) > BROWSER_AUTOMATION_MAX_RESULT_BYTES) {
      throw new McpError(-32002, "Browser result exceeds the response limit");
    }
    return toolResult;
  }

  /**
   * A transport retry reuses the JSON-RPC id and arguments of the credential's
   * latest mutation. Resending its internal arguments lets the broker replay
   * the first result instead of applying the effect again. JSON-RPC ids
   * restart with a new client, so the match only holds for one request
   * deadline; after that, the same id and arguments are a new call.
   */
  private prepareCall(
    claims: BrowserAutomationCredentialClaims,
    state: CredentialState,
    operation: BrowserAutomationPublicOperation,
    args: Record<string, unknown>,
    toolCallId: string,
  ): PreparedCall {
    const fingerprint = JSON.stringify([operation, args]);
    const previous = state.lastMutation;
    const withinRetryWindow = previous !== undefined && this.now() - previous.deliveredAt <= REQUEST_DEADLINE_MS;
    if (withinRetryWindow && previous.toolCallId === toolCallId && previous.fingerprint === fingerprint) {
      const request = this.parseRequest(claims, state, operation, previous.args, previous.expectedControlEpoch);
      return { kind: "request", request, redelivered: true };
    }
    const translation = translateBrowserToolArgs(operation, args, state.ledger);
    if (translation.kind === "invalid") throw new McpError(ErrorCode.InvalidParams, "Invalid browser tool arguments");
    if (translation.kind === "refused") return { kind: "refused", result: refusal(translation.error) };
    const request = this.parseRequest(claims, state, operation, translation.args, translation.expectedControlEpoch);
    if (MUTATIONS.has(operation)) {
      state.lastMutation = {
        toolCallId,
        fingerprint,
        args: translation.args,
        expectedControlEpoch: translation.expectedControlEpoch,
        deliveredAt: this.now(),
      };
    }
    return { kind: "request", request, redelivered: false };
  }

  private parseRequest(
    claims: BrowserAutomationCredentialClaims,
    state: CredentialState,
    operation: BrowserAutomationPublicOperation,
    args: Record<string, unknown>,
    expectedControlEpoch: number,
  ): BrowserAutomationRequest {
    const parsed = BrowserAutomationRequestSchema().safeParse({
      contractVersion: BROWSER_AUTOMATION_CONTRACT_VERSION,
      workspaceId: claims.workspaceId,
      threadId: claims.threadId,
      providerSessionId: claims.providerSessionId,
      providerInstanceId: claims.mcodeSessionId,
      requestId: NodeCrypto.randomUUID(),
      sequence: (state.sequence += 1),
      deadline: this.now() + REQUEST_DEADLINE_MS,
      expectedControlEpoch,
      operation,
      args,
    });
    if (!parsed.success) throw new McpError(ErrorCode.InvalidParams, "Invalid browser tool arguments");
    return parsed.data;
  }

  private snapshotIdFor(response: BrowserAutomationResponse): number | undefined {
    if (!response.ok || response.result.operation !== "inspect" || !response.result.snapshot) return undefined;
    this.snapshotCounter += 1;
    return this.snapshotCounter;
  }

  private credentialState(credentialId: string): CredentialState {
    this.sweep();
    const existing = this.credentials.get(credentialId);
    if (existing) {
      existing.lastUsedAt = this.now();
      return existing;
    }
    while (this.credentials.size >= this.maxSequenceEntries) this.evictOldestSequence();
    const state: CredentialState = { sequence: 0, lastUsedAt: this.now(), ledger: EMPTY_BROWSER_TOOL_LEDGER };
    this.credentials.set(credentialId, state);
    return state;
  }

  private evictOldestSequence(): void {
    let oldest: [string, { lastUsedAt: number }] | undefined;
    for (const entry of this.credentials) {
      if (!oldest || entry[1].lastUsedAt < oldest[1].lastUsedAt) oldest = entry;
    }
    if (oldest) this.credentials.delete(oldest[0]);
  }

  private async executeToolCall(
    claims: BrowserAutomationCredentialClaims,
    call: McodeToolCall,
    request: BrowserAutomationRequest,
  ): Promise<BrowserAutomationResponse> {
    const startedAt = this.now();
    this.broker.recordMcpLifecycle("mcp-routing", claims.providerId, request, { outcome: "accepted" });
    const activeKey = JSON.stringify([claims.credentialId, call.toolCallId]);
    const active: ActiveCall = { claims, requestId: request.requestId, sequence: request.sequence };
    let result: BrowserAutomationResponse;
    try {
      result = await runToolkitEffect(Effect.scoped(this.executeActiveCall(activeKey, active, request)), call.signal, this.effectRunner);
    } catch (error) {
      if (!call.signal.aborted) throw error;
      result = { contractVersion: BROWSER_AUTOMATION_CONTRACT_VERSION, requestId: request.requestId, sequence: request.sequence, ok: false,
        error: { code: "OPERATION_CANCELLED", message: "Browser operation was cancelled by its provider", retryable: false,
          stage: "transport", effect: "none", recovery: "do_not_retry", correlationId: request.requestId } };
    }
    this.broker.recordMcpLifecycle("receipt-delivery", claims.providerId, request, {
      durationMs: Math.max(0, this.now() - startedAt),
      outcome: result.ok ? "completed" : "failed",
      settlement: result.ok || result.error.effect !== "unknown" ? "complete" : "unknown",
    });
    return result;
  }

  private assertAdmitted(activeKey: string): void {
    if (this.activeCalls.has(activeKey)) {
      throw new McpError(ErrorCode.InvalidRequest, "Browser tool request id is already active");
    }
    if (this.activeCalls.size >= this.maxSequenceEntries) {
      throw new McpError(-32004, "Browser tool call capacity is exhausted");
    }
  }

  private executeActiveCall(
    activeKey: string,
    active: ActiveCall,
    request: BrowserAutomationRequest,
  ) {
    const toolkit = this;
    return Effect.gen(function* () {
      yield* Effect.acquireRelease(toolkitAttempt(() => {
        toolkit.assertAdmitted(activeKey);
        toolkit.activeCalls.set(activeKey, active);
      }), (_, exit) => Effect.sync(() => {
        if (toolkit.activeCalls.get(activeKey) !== active) return;
        toolkit.activeCalls.delete(activeKey);
        if (Exit.hasInterrupts(exit)) toolkit.broker.cancelFromProvider(active.claims, active.requestId, active.sequence);
      }));
      return yield* toolkitExternal(() => toolkit.broker.execute(active.claims, request));
    });
  }
}
