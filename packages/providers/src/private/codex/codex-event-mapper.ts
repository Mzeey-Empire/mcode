import { withToolMetadata, toolSubject } from "../tool-metadata.js";
import type { ToolKind, ToolSubject } from "@mcode/contracts/models/tool-kind";
import * as NodeCrypto from "node:crypto";
import { mapCodexNotice } from "./codex-notices.js";
import { parseCodexNotification, type CodexTokenUsage } from "./codex-notification-validation.js";
import { codexIgnoredNotificationReason, type CodexNotificationDisposition } from "./codex-notification-policy.js";
import { logger } from "@mcode/shared";
import { AgentEventType } from "@mcode/contracts/events/agent-event";
import type { AgentEvent } from "@mcode/contracts/events/agent-event";
import type { ApprovalRequestBody } from "@mcode/contracts/models/approval";
import type { CodexChildEvidence, CodexCollaborationEvidence, ProviderRuntimeEvent } from "@mcode/contracts/events/provider-runtime-event";
import type { GoalState } from "@mcode/contracts/models/goal";
import type { ProviderFileMutationStart } from "@mcode/contracts/providers/interfaces";
import {
  BoundedToolOutputBuffer,
  boundToolOutput,
  type BoundedToolOutputResult,
} from "../../bounded-tool-output.js";
import type {
  CodexNotification,
  CompletedItem,
  McpServerStartupStatus,
  ThreadGoal,
} from "./codex-types.js";
import { classifyCodexFailure, readCodexErrorInfo, type CodexRateLimitWindows } from "./codex-failure-classifier.js";
import { readCodexRateLimits } from "./codex-input-mapper.js";

type CodexMappedEvent = AgentEvent & {
  codexChild?: CodexChildEvidence;
  planCapture?: ProviderRuntimeEvent["planCapture"];
};
interface CodexAssistantTextItem {
  text: string;
  phase: "commentary" | "final_answer" | undefined;
  status: "open" | "closed" | "completed";
}

function assistantPhase(phase: unknown): CodexAssistantTextItem["phase"] {
  return phase === "commentary" || phase === "final_answer" ? phase : undefined;
}

type ToolResultAgentEvent = Extract<CodexMappedEvent, { type: typeof AgentEventType.ToolResult }>;
type ToolUseAgentEvent = Extract<CodexMappedEvent, { type: typeof AgentEventType.ToolUse }>;

function stampItemToolEvents(notification: CodexNotification, events: CodexMappedEvent[]): CodexMappedEvent[] {
  if (notification.unrecognized) return events;
  const timestamp = notification.method === "item/started" ? notification.params.startedAtMs
    : notification.method === "item/completed" ? notification.params.completedAtMs
    : undefined;
  if (timestamp === undefined) return events;
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return events;
  const occurredAt = date.toISOString();
  // Command state is reused at approval, when timing needs to start afresh.
  return events.map((event) => event.type === AgentEventType.ToolUse || event.type === AgentEventType.ToolResult
    ? { ...event, occurredAt }
    : event);
}

type ChildNotificationContext = {
  childThreadId: string | undefined;
  parentCollaborationItemId: string | undefined;
  nativeTurnId: string | undefined;
};

/** Native identity retained until the provider binds this private notification to an execution. */
export interface CodexPendingFileMutationStart extends ProviderFileMutationStart {
  nativeThreadId?: string;
  nativeTurnId?: string;
}

/** Joins reasoning summary and content parts as markdown paragraphs, live and on completion alike. */
const REASONING_PART_SEPARATOR = "\n\n";

/** Streaming delta methods for the main Codex thread. */
export const CODEX_STREAMING_DELTA_METHODS: ReadonlySet<string> = new Set([
  "item/agentMessage/delta",
  "item/commandExecution/outputDelta", "item/reasoning/textDelta",
  "item/reasoning/summaryTextDelta", "item/plan/delta",
]);

/** Methods whose late content cannot change an already completed turn. */
const TURN_CONTENT_METHODS = new Set([
  ...CODEX_STREAMING_DELTA_METHODS,
  "item/started", "item/completed", "turn/plan/updated", "turn/completed", "error",
]);

/** Item types with no transcript projection; main-route contextCompaction still maps to Compacting status (module-level to avoid per-call allocation). */
const SILENT_ITEM_TYPES = new Set([
  "webSearch", "plan", "imageView", "imageGeneration",
  "contextCompaction", "enteredReviewMode", "exitedReviewMode",
]);

/**
 * Maps raw JSON-RPC 2.0 notifications from the Codex app-server into
 * strongly-typed `AgentEvent` objects consumed by the rest of the mcode system.
 *
 * Handles the actual notification protocol from codex app-server >= 0.104.0.
 * Source: codex-rs/app-server-protocol/schema/typescript/ServerNotification.ts
 *
 * Tool lifecycle: `item/started` emits a running tool row when Codex gives us
 * a stable item id, even if the payload is sparse. `item/completed` enriches
 * that row with full input details and emits the matching result.
 *
 * Subagent nesting: `item/started` for `spawnAgent` collabs emits the `Agent`
 * tool row early, but the spawn item's own completion is suppressed because it
 * only means the child thread was created. The row completes from the child
 * thread's `turn/completed`, or from `wait`'s per-child `agentsStates`,
 * whichever arrives first. `wait` itself is parent-thread plumbing and never
 * emits a row. Parent turn completion does not synthesize sub-agent results;
 * some rejected spawn attempts have no receiver thread and no later completion.
 * Child tools on the parent thread use `collabScopeStack` (single open collab
 * only; parallel collabs omit stack peek to avoid mis-attribution). Child tools
 * on Codex receiver threads use `receiverThreadIds` from completed `spawnAgent`
 * collabs mapped to the collab item id.
 *
 * Thinking stream: `item/reasoning/*` maps to `AgentEventType.ReasoningDelta` keyed by the
 * native reasoning item id, and `item/completed` for that item emits the unstreamed suffix
 * with `done: true`. Plan text is captured only from the completed native item.
 *
 * Native phase classifies assistant text when available. Item completion closes
 * text immediately; phase-less items retain exact identity for later promotion.
 * Only the owning native turn completion ends execution.
 */
/** Streamed fragments carry no stable native event id, so child dedupe must pass them through. */
function isStreamedFragment(event: AgentEvent): boolean {
  return event.type === AgentEventType.TextDelta || event.type === AgentEventType.ReasoningDelta;
}

/** Item types that appear as user-visible tools in the narrative. */
const TOOL_LIKE_ITEM_TYPES = new Set([
  "commandExecution", "mcpToolCall", "dynamicToolCall",
  "fileChange", "collabAgentToolCall", "function_call", "webSearch",
]);

const CODEX_TASK_NAME_LINE = /^task_name:\s*([a-z0-9_]{1,96})$/i;
const CODEX_NAMED_CHILD_PROMPT = /^You are the child agent named ([a-z0-9_]{1,96})\.(?:\s|$)/i;

const FALLBACK_ASSISTANT_ITEM_ID = "__codex_assistant_message__";
const MAX_EARLY_CHILD_THREADS = 8;
const MAX_EARLY_CHILD_NOTIFICATIONS = 64;
const MAX_RETAINED_CHILD_THREADS = 32;
const SUBAGENT_LIFECYCLE_TOOL_NAME = "__McodeSubagentLifecycle";
const MAX_LIFECYCLE_PARENT_ID_LENGTH = 128;

function dispatchNativeHandler<T>(handlers: object, key: unknown): T | undefined {
  if (typeof key !== "string" || !Object.hasOwn(handlers, key)) return undefined;
  const handler = (handlers as Record<string, unknown>)[key];
  return typeof handler === "function" ? (handler as () => T)() : undefined;
}

const EARLY_CHILD_FILE_TOOL_NAMES = new Set([
  "apply_patch", "create", "delete", "edit", "move", "remove", "rename",
  "searchreplace", "strreplace", "write",
]);

function mcpTextBlock(block: unknown): string[] {
  if (typeof block !== "object" || block === null) return [];
  if (!("type" in block) || block.type !== "text") return [];
  return "text" in block && typeof block.text === "string" ? [block.text] : [];
}

/** Maps Codex app-server notifications into Mcode agent events. */
export class CodexEventMapper {
  private readonly assistantItems = new Map<string, CodexAssistantTextItem>();
  private readonly assistantItemAliases = new Map<string, string>();
  private currentAssistantItemId: string | undefined;
  private legacyAssistantCandidateId: string | undefined;
  private finalAssistantText: string | undefined;
  private assistantIdentityScope: string = NodeCrypto.randomUUID();
  private assistantFallbackSequence = 0;
  /**
   * Streamed reasoning text per native reasoning item, so `item/completed` emits only the
   * unstreamed suffix of its own item. One turn can carry several reasoning items.
   */
  private readonly streamedReasoningByItem = new Map<string, string>();
  /** Last summary or content part streamed per reasoning item, so a new part starts a new paragraph. */
  private readonly reasoningPartByItem = new Map<string, string>();
  /** Per-turn sequence for synthetic update_plan tool calls from turn/plan/updated. */
  private planUpdateSeq = 0;
  private readonly threadId: string;
  /** Codex app-server's own main thread id. Distinct from Mcode's persisted thread UUID. */
  private mainCodexThreadId: string | undefined;
  /** Native turn identity that owns direct approval-review notifications. */
  private activeMainTurnId: string | undefined;
  private turnTokenUsage: CodexTokenUsage | undefined;
  /** Retries Codex announced with `error.willRetry` during the current turn. */
  private turnRetriesMade = 0;
  /** Account limits outlive turns: Codex reports them when they change, not when a turn fails. */
  private readonly accountRateLimits: CodexRateLimitWindows = {};
  private turnTokenBaseline: Pick<CodexTokenUsage["total"], "totalTokens" | "cachedInputTokens" | "outputTokens"> | undefined;
  /** Per-item streaming command output buffers, keyed by itemId. */
  private readonly commandOutputBuffers = new Map<string, BoundedToolOutputBuffer>();
  private readonly runningCommands = new Map<string, { nativeTurnId: string; taskId: string; label: string }>();
  private readonly commandCalls = new Map<string, { use: ToolUseAgentEvent; child?: ChildNotificationContext } | "denied">();
  /** Start-time ToolUse signatures, so completion enrichment only emits when details changed. */
  private readonly startedToolUseSignatures = new Map<string, string>();
  /**
   * Open `collabAgentToolCall` item ids (LIFO). `item/started` pushes;
   * `item/completed` for the same collab pops. Nested collabs are supported.
   * Child tool rows use `parentToolCallId` = stack peek so the narrative nests them.
   */
  private collabScopeStack: string[] = [];
  /** Collab ids for which `item/started` already emitted `ToolUse` (completion emits `ToolResult` only). */
  private collabToolUseFromStartIds = new Set<string>();
  /** Agent row ids emitted during this turn, retained across representation-specific lifecycle completion. */
  private emittedAgentToolUseIds = new Set<string>();
  /** Spawn-agent rows with a known receiver thread that have not received child completion yet. */
  private openSpawnAgentIds = new Set<string>();
  /** Spawn-agent rows already completed by child turn completion or wait state. */
  private completedSpawnAgentIds = new Set<string>();
  /** Completed spawn results retained for late metadata-only updates. */
  private completedSpawnAgentResults = new Map<string, ToolResultAgentEvent>();
  /** Late metadata for spawned Agent rows, keyed by parent collab item id. */
  private spawnAgentToolInputById = new Map<string, Record<string, unknown>>();
  /** Authoritative Codex child-thread model metadata, keyed by child thread id. */
  private childThreadMetadataById = new Map<string, Record<string, string>>();
  /** Parent Agent rows for nested native sub-agents, keyed by child Agent row id. */
  private parentAgentToolCallIdById = new Map<string, string>();
  /** Native evidence for nested spawn Agent rows, used when their receiver turn completes. */
  private readonly childSpawnEvidenceByCollabId = new Map<string, CodexChildEvidence>();
  /** Private assistant text streamed by Codex child threads, keyed by child thread id. */
  private childAssistantTextByThreadId = new Map<string, BoundedToolOutputBuffer>();
  /** Native assistant item ids used to give completed child messages structural identity. */
  private childAssistantItemIdByThreadId = new Map<string, string>();
  /** Ordinal event identity for child deltas because Codex notifications have no notification id. */
  private childAssistantTextEventCountByItemId = new Map<string, number>();
  /** Parent follow-up prompts waiting for the next turn on an existing child thread. */
  private pendingChildPromptByThreadId = new Map<string, string>();
  /** Native child turn ids learned from exact turn-start evidence. */
  private childTurnIdByThreadId = new Map<string, string>();
  /** Suppresses duplicate native child turn-start notifications. */
  private readonly emittedChildTurnStarts = new Set<string>();
  /** Suppresses duplicate child semantic events across mapper replay paths. */
  private readonly emittedChildNativeEventIds = new Set<string>();
  /** Suppresses repeated native child notifications before semantic mapping. */
  private readonly seenChildNativeNotificationKeys = new Set<string>();
  /** Forces streamed output through artifact spooling during memory pressure. */
  private forceOutputArtifacts = false;
  /**
   * Collab ids pushed onto the stack via the legacy path (`item/completed`
   * arrived without a prior `item/started`). These need to be popped once the
   * coordinator moves on, otherwise tool calls that fire AFTER the legacy
   * collab's children still incorrectly attach to it.
   */
  private pendingLegacyCollabPops = new Set<string>();
  /**
   * Maps Codex child thread ids (`receiverThreadIds` from `spawnAgent` collabs) to the
   * parent-thread `collabAgentToolCall` item id so shell/file tools on child threads nest
   * under the correct Agent row even when multiple sub-agents run in parallel.
   */
  private collabReceiverThreadToCollabId = new Map<string, string>();
  /** Receiver ids present at item start require exact child-turn binding before routing. */
  private readonly strictChildTurnThreads = new Set<string>();
  /** Shared bounded retention order for child routing and exact turn evidence. */
  private readonly retainedChildThreadIds = new Map<string, null>();
  /** Bounded mutation/collab notifications received before spawn receiver metadata. */
  private earlyChildNotificationsByThread = new Map<string, CodexNotification[]>();
  private earlyChildNotificationCount = 0;
  /** Bounded child items held until the receiver reports an exact native turn id. */
  private readonly childNotificationsBeforeTurnByThread = new Map<string, CodexNotification[]>();
  private childNotificationsBeforeTurnCount = 0;
  /** Child events replayed while the current main-thread notification registers receivers. */
  private replayedChildEvents: CodexMappedEvent[] = [];
  /** Monotonic sequence that keeps repeated native subagent interactions distinct. */
  private subagentInteractionSequence = 0;
  /**
   * True once `turn/completed` fired but before the next turn's `turn/started`.
   * While this is set we suppress all event emission so trailing notifications
   * (late `item/reasoning/*`, late `item/agentMessage/delta`) can't keep the
   * thinking timeline scrolling after the turn footer says "done".
   */
  private turnEnded = false;
  /** Main-thread compaction items started and not yet completed; the server rejects turnComplete while one is open. */
  private readonly openCompactionItemIds = new Set<string>();
  /** Stable native review identities may repeat after reconnect; publish one terminal outcome. */
  private readonly completedApprovalReviewIds = new Set<string>();
  private readonly capturedPlanItemIds = new Set<string>();
  /** A completion without this matching start belongs to an old dispatch attempt. */
  private readonly startedApprovalReviewIds = new Set<string>();
  /** Native review events are visible only for the frozen automatic supervised dispatch. */
  private showApprovalReview = false;

  constructor(
    threadId: string,
    mainCodexThreadId?: string,
    private readonly onPendingMutationStart?: (event: CodexPendingFileMutationStart) => void,
    private readonly supportsBackgroundCommands = false,
  ) {
    this.threadId = threadId;
    this.mainCodexThreadId = mainCodexThreadId;
  }

  /** Updates the app-server thread id used to classify incoming notifications. */
  setMainCodexThreadId(threadId: string): void {
    this.mainCodexThreadId = threadId;
  }

  /** Identifies the requesting native thread using metadata already observed by this adapter. */
  approvalOrigin(nativeThreadId: unknown): ApprovalRequestBody["origin"] {
    if (typeof nativeThreadId !== "string" || !nativeThreadId || !this.mainCodexThreadId || nativeThreadId === this.mainCodexThreadId) {
      return { kind: "agent" };
    }
    const parentToolCallId = this.collabReceiverThreadToCollabId.get(nativeThreadId);
    return {
      kind: "subagent",
      label: this.subagentApprovalLabel(nativeThreadId, parentToolCallId),
      ...(parentToolCallId ? { parentToolCallId } : {}),
    };
  }

  private subagentApprovalLabel(nativeThreadId: string, parentToolCallId: string | undefined): string {
    const toolInput = parentToolCallId ? this.spawnAgentToolInputById.get(parentToolCallId) : undefined;
    const identity = this.childThreadMetadataById.get(nativeThreadId)?.agentName;
    const agentName = toolInput ? this.stringField(toolInput, "agentName") : undefined;
    const agentPath = toolInput ? this.stringField(toolInput, "agentPath") : undefined;
    for (const label of [identity, agentName, agentPath?.split("/").filter(Boolean).pop()]) {
      if (label?.trim()) return label.trim().slice(0, 200);
    }
    return "Subagent";
  }

  /** Reports whether a native thread was structurally registered by a Codex collaboration item. */
  hasReceiverThread(threadId: string): boolean {
    return this.collabReceiverThreadToCollabId.has(threadId);
  }

  /** Enables or disables artifact-first buffering for future output chunks. */
  setOutputTruncationMode(enabled: boolean): void {
    this.forceOutputArtifacts = enabled;
    for (const buffer of this.commandOutputBuffers.values()) {
      buffer.setForceArtifact(enabled);
    }
    for (const buffer of this.childAssistantTextByThreadId.values()) {
      buffer.setForceArtifact(enabled);
    }
  }

  private commandOutputBuffer(toolCallId: string): BoundedToolOutputBuffer {
    let buffer = this.commandOutputBuffers.get(toolCallId);
    if (!buffer) {
      buffer = new BoundedToolOutputBuffer(this.threadId, toolCallId, {
        forceArtifact: this.forceOutputArtifacts,
      });
      this.commandOutputBuffers.set(toolCallId, buffer);
    }
    return buffer;
  }

  private nextChildAssistantTextEventId(childThreadId: string, itemId: string, parentCollaborationItemId: string): string {
    const key = `${childThreadId}:${itemId}`;
    const ordinal = (this.childAssistantTextEventCountByItemId.get(key) ?? 0) + 1;
    this.childAssistantTextEventCountByItemId.set(key, ordinal);
    return this.childNativeEventId(AgentEventType.TextDelta, {
      nativeThreadId: childThreadId,
      parentCollaborationItemId,
      nativeItemId: itemId,
      itemEventKey: String(ordinal),
    });
  }

  private clearChildAssistantItemBuffers(childThreadId: string | undefined): void {
    if (!childThreadId) return;
    for (const key of this.childAssistantTextEventCountByItemId.keys()) {
      if (key.startsWith(`${childThreadId}:`)) this.childAssistantTextEventCountByItemId.delete(key);
    }
  }

  private childAssistantBuffer(childThreadId: string): BoundedToolOutputBuffer {
    let buffer = this.childAssistantTextByThreadId.get(childThreadId);
    if (!buffer) {
      const collabId = this.collabReceiverThreadToCollabId.get(childThreadId) ?? childThreadId;
      buffer = new BoundedToolOutputBuffer(this.threadId, collabId, {
        forceArtifact: this.forceOutputArtifacts,
      });
      this.childAssistantTextByThreadId.set(childThreadId, buffer);
    }
    return buffer;
  }

  private async boundedOutput(
    toolCallId: string,
    output: string | BoundedToolOutputBuffer | undefined,
    fallback = "",
  ): Promise<BoundedToolOutputResult> {
    if (output instanceof BoundedToolOutputBuffer) {
      return await output.finalize(fallback);
    }
    return await boundToolOutput({
      threadId: this.threadId,
      toolCallId,
      output: output ?? fallback,
      forceArtifact: this.forceOutputArtifacts,
    });
  }

  private async toolResultEvent(args: {
    toolCallId: string;
    output: string | BoundedToolOutputBuffer | undefined;
    isError: boolean;
    denied?: true;
    exitCode?: number;
    toolInput?: Record<string, unknown>;
    fallback?: string;
  }): Promise<ToolResultAgentEvent> {
    const bounded = await this.boundedOutput(args.toolCallId, args.output, args.fallback);
    return {
      type: AgentEventType.ToolResult,
      threadId: this.threadId,
      toolCallId: args.toolCallId,
      output: bounded.output,
      isError: args.isError,
      ...(args.denied ? { denied: true } : {}),
      ...(args.exitCode !== undefined ? { exitCode: args.exitCode } : {}),
      ...(bounded.outputTruncated
        ? {
            outputTruncated: true,
            outputTotalBytes: bounded.outputTotalBytes,
            outputArtifactPath: bounded.outputArtifactPath,
          }
        : {}),
      ...(args.toolInput && Object.keys(args.toolInput).length > 0 ? { toolInput: args.toolInput } : {}),
    };
  }

  /** Reads `params.threadId` from a Codex notification when present. */
  private notificationThreadId(notification: CodexNotification): string | undefined {
    const tid = this.noticeRecord(notification.params).threadId;
    return typeof tid === "string" && tid.length > 0 ? tid : undefined;
  }

  private nativeTurnId(notification: CodexNotification): string | undefined {
    const params = this.noticeRecord(notification.params);
    const turn = params.turn;
    if (turn && typeof turn === "object") {
      const id = (turn as Record<string, unknown>).id;
      if (typeof id === "string" && id.length > 0) return id;
    }
    const id = params.turnId;
    return typeof id === "string" && id.length > 0 ? id : undefined;
  }

  private bufferedChildTurnId(childThreadId: string | undefined): string | undefined {
    return childThreadId ? this.childTurnIdByThreadId.get(childThreadId) : undefined;
  }

  private withChildEvidence(
    events: CodexMappedEvent[],
    evidence: CodexChildEvidence,
  ): CodexMappedEvent[] {
    const attributed = events.map((event) => ({
      ...event,
      codexChild: {
        ...evidence,
        nativeEventId: evidence.nativeEventId ?? this.childNativeEventId(event.type, evidence),
      },
    } as CodexMappedEvent));
    for (const event of attributed) {
      if (
        event.type === AgentEventType.ToolUse
        && event.toolName === "Agent"
        && event.toolInput?.codexCollabKind === "spawnAgent"
      ) {
        this.rememberChildSpawnEvidence(event.toolCallId, evidence);
      }
    }
    return attributed;
  }

  /** Captures nested spawn attribution before receiver registration can replay buffered child events. */
  private rememberChildSpawnEvidence(collabId: string, evidence: CodexChildEvidence | undefined): void {
    if (evidence) this.childSpawnEvidenceByCollabId.set(collabId, evidence);
  }

  /** Derives nested spawn attribution from the exact native child receiver that emitted it. */
  private childSpawnEvidenceFromNotification(
    notification: CodexNotification | undefined,
    nativeItemId: string,
    itemEventKey: string,
  ): CodexChildEvidence | undefined {
    if (!notification) return undefined;
    const nativeThreadId = this.notificationThreadId(notification);
    const parentCollaborationItemId = nativeThreadId
      ? this.collabReceiverThreadToCollabId.get(nativeThreadId)
      : undefined;
    if (!nativeThreadId || !parentCollaborationItemId) return undefined;
    const nativeTurnId = this.bufferedChildTurnId(nativeThreadId) ?? this.nativeTurnId(notification);
    return {
      nativeThreadId,
      ...(nativeTurnId ? { nativeTurnId } : {}),
      parentCollaborationItemId,
      nativeItemId,
      itemEventKey,
    };
  }

  private childNativeEventId(
    eventType: string,
    evidence: {
      nativeThreadId: string;
      nativeTurnId?: string;
      parentCollaborationItemId: string;
      nativeItemId?: string;
      itemEventKey?: string;
    },
  ): string {
    const structuralEvidence = JSON.stringify([
      eventType,
      evidence.nativeThreadId,
      evidence.nativeTurnId ?? "",
      evidence.parentCollaborationItemId,
      evidence.nativeItemId ?? "",
      evidence.itemEventKey ?? "",
    ]);
    return `codex-child:${NodeCrypto.createHash("sha256").update(structuralEvidence).digest("hex")}`;
  }

  private dedupeChildEvents(events: CodexMappedEvent[]): CodexMappedEvent[] {
    const deduped: CodexMappedEvent[] = [];
    for (const event of events) {
      if (isStreamedFragment(event) || !("codexChild" in event) || !event.codexChild?.nativeEventId) {
        deduped.push(event);
        continue;
      }
      const eventId = event.codexChild.nativeEventId;
      if (this.emittedChildNativeEventIds.has(eventId)) continue;
      this.emittedChildNativeEventIds.add(eventId);
      while (this.emittedChildNativeEventIds.size > MAX_EARLY_CHILD_NOTIFICATIONS * 2) {
        const oldest = this.emittedChildNativeEventIds.values().next().value as string | undefined;
        if (!oldest) break;
        this.emittedChildNativeEventIds.delete(oldest);
      }
      deduped.push(event);
    }
    return deduped;
  }

  private childNativeNotificationKey(notification: CodexNotification): string | undefined {
    const childThreadId = this.notificationThreadId(notification);
    if (!childThreadId) return undefined;
    const item = (notification.params as Record<string, unknown>).item as { id?: unknown } | undefined;
    const itemId = typeof item?.id === "string" ? item.id : undefined;
    const nativeTurnId = this.nativeTurnId(notification);
    if (notification.method === "turn/started" || notification.method === "turn/completed") {
      return JSON.stringify([notification.method, childThreadId, nativeTurnId ?? ""]);
    }
    if (itemId) return JSON.stringify([notification.method, childThreadId, nativeTurnId ?? "", itemId]);
    return undefined;
  }

  private markChildNativeNotification(notification: CodexNotification): boolean {
    const key = this.childNativeNotificationKey(notification);
    if (!key) return false;
    if (this.seenChildNativeNotificationKeys.has(key)) return true;
    this.seenChildNativeNotificationKeys.add(key);
    while (this.seenChildNativeNotificationKeys.size > MAX_EARLY_CHILD_NOTIFICATIONS * 2) {
      const oldest = this.seenChildNativeNotificationKeys.values().next().value as string | undefined;
      if (!oldest) break;
      this.seenChildNativeNotificationKeys.delete(oldest);
    }
    return false;
  }

  /** Classifies the notification against the app-server's main and known receiver threads. */
  private classifyNotificationThread(notification: CodexNotification): "main" | "child" | "unknown" {
    const notifThread = this.notificationThreadId(notification);
    if (!notifThread) return "main";
    if (this.collabReceiverThreadToCollabId.has(notifThread)) return "child";
    if (this.mainCodexThreadId) {
      return notifThread === this.mainCodexThreadId ? "main" : "unknown";
    }
    return "main";
  }

  /** Retains only bounded notifications that can establish or report explicit child mutations. */
  private bufferEligibleEarlyChildNotification(notification: CodexNotification): boolean {
    const childThreadId = this.notificationThreadId(notification);
    if (!childThreadId || !this.isEligibleEarlyChildNotification(notification)) return false;
    if (this.markChildNativeNotification(notification)) return true;
    if (this.earlyChildNotificationCount >= MAX_EARLY_CHILD_NOTIFICATIONS) return false;
    let pending = this.earlyChildNotificationsByThread.get(childThreadId);
    if (!pending) {
      if (this.earlyChildNotificationsByThread.size >= MAX_EARLY_CHILD_THREADS) return false;
      pending = [];
      this.earlyChildNotificationsByThread.set(childThreadId, pending);
    }
    pending.push(notification);
    this.earlyChildNotificationCount += 1;
    this.capturePendingMutationStart(notification);
    logger.debug("CodexEventMapper: buffering eligible early child notification", {
      method: notification.method,
      notificationThreadId: childThreadId,
    });
    return true;
  }

  /** Hold structurally attributed child items until exact native turn evidence arrives. */
  private bufferChildNotificationBeforeTurn(notification: CodexNotification): boolean {
    const childThreadId = this.notificationThreadId(notification);
    if (!childThreadId || this.childNotificationsBeforeTurnCount >= MAX_EARLY_CHILD_NOTIFICATIONS) {
      return false;
    }
    let pending = this.childNotificationsBeforeTurnByThread.get(childThreadId);
    if (!pending) {
      if (this.childNotificationsBeforeTurnByThread.size >= MAX_EARLY_CHILD_THREADS) return false;
      pending = [];
      this.childNotificationsBeforeTurnByThread.set(childThreadId, pending);
    }
    pending.push(notification);
    this.childNotificationsBeforeTurnCount += 1;
    return true;
  }

  private drainChildNotificationsBeforeTurn(childThreadId: string): CodexNotification[] {
    const pending = this.childNotificationsBeforeTurnByThread.get(childThreadId) ?? [];
    this.childNotificationsBeforeTurnByThread.delete(childThreadId);
    this.childNotificationsBeforeTurnCount -= pending.length;
    return pending;
  }

  /** Captures file state at an eligible unknown child start without publishing an attributed tool row. */
  private capturePendingMutationStart(notification: CodexNotification): void {
    if (notification.method !== "item/started" || !this.onPendingMutationStart) return;
    const item = notification.params.item as CompletedItem | undefined;
    const itemId = typeof item?.id === "string" ? item.id : undefined;
    if (!item || !itemId || item.type === "collabAgentToolCall") return;
    const toolUse = this.buildToolUseEvent(item, itemId, notification);
    if (!toolUse || toolUse.type !== AgentEventType.ToolUse) return;
    this.onPendingMutationStart({
      threadId: toolUse.threadId,
      nativeThreadId: this.notificationThreadId(notification),
      nativeTurnId: this.nativeTurnId(notification),
      toolCallId: toolUse.toolCallId,
      toolName: toolUse.toolName,
      toolInput: toolUse.toolInput,
    });
  }

  private isEligibleEarlyChildNotification(notification: CodexNotification): boolean {
    const { method } = notification;
    if (method === "turn/started" || method === "turn/completed") return true;
    if (method !== "item/started" && method !== "item/completed") return false;
    return this.isEarlyChildMutationItem(notification.params.item as CompletedItem | undefined);
  }

  private isEarlyChildMutationItem(item: CompletedItem | undefined): boolean {
    if (item?.type === "fileChange" || item?.type === "collabAgentToolCall") return true;
    if (item?.type !== "function_call" || typeof item.name !== "string") return false;
    return EARLY_CHILD_FILE_TOOL_NAMES.has(item.name.toLowerCase());
  }

  /** Child receiver threads project assistant text and tool rows into their own canonical timeline. */
  private async mapChildThreadNotification(notification: CodexNotification): Promise<CodexMappedEvent[]> {
    const childThreadId = this.notificationThreadId(notification);
    this.rememberChildTurnId(notification, childThreadId);
    const context = this.childNotificationContext(notification);
    const notice = await this.mapDirectNotification(notification);
    if (notice) return this.withChildNotificationEvidence(notice, context, undefined, "notice");
    const handlers: Record<string, () => CodexMappedEvent[] | Promise<CodexMappedEvent[]>> = {
      "turn/started": () => this.mapChildTurnStarted(context),
      "mcpServer/startupStatus/updated": () => this.mapChildMcpStartupStatus(notification, context),
      "thread/tokenUsage/updated": () => [],
      "item/commandExecution/outputDelta": () => this.mapChildCommandOutputDelta(notification),
      "item/agentMessage/delta": () => this.mapChildAssistantDelta(notification, context),
      "item/reasoning/textDelta": () => [],
      "item/reasoning/summaryTextDelta": () => [],
      error: () => this.mapChildError(notification, context),
      "item/started": () => this.mapChildItemStarted(notification, context),
      "item/completed": () => this.mapChildItemCompleted(notification, context),
      "turn/completed": () => this.mapChildTurnCompleted(notification, context),
    };
    const events = await dispatchNativeHandler<CodexMappedEvent[] | Promise<CodexMappedEvent[]>>(handlers, notification.method);
    if (events !== undefined) return events;
    const ignoredReason = codexIgnoredNotificationReason(notification.method);
    if (ignoredReason) {
      this.disposition = { kind: "ignored-with-reason", reason: ignoredReason };
      return [];
    }
    return this.withChildNotificationEvidence(this.unknownNotification(notification.method), context, undefined, "notice");
  }

  private childNotificationContext(notification: CodexNotification): ChildNotificationContext {
    const childThreadId = this.notificationThreadId(notification);
    return {
      childThreadId,
      parentCollaborationItemId: childThreadId ? this.collabReceiverThreadToCollabId.get(childThreadId) : undefined,
      nativeTurnId: this.bufferedChildTurnId(childThreadId) ?? this.nativeTurnId(notification),
    };
  }

  private mapChildMcpStartupStatus(notification: CodexNotification, context: ChildNotificationContext): CodexMappedEvent[] {
    const events = this.mapMcpStartupStatus(notification);
    const { childThreadId, parentCollaborationItemId, nativeTurnId } = context;
    if (!childThreadId || !parentCollaborationItemId) return events;
    const evidence = { nativeThreadId: childThreadId, parentCollaborationItemId,
      ...(nativeTurnId ? { nativeTurnId } : {}) };
    // Distinct servers and startup states must survive child-event deduplication.
    const nativeEventId = this.childNativeEventId(AgentEventType.McpServerStartupStatus,
      { ...evidence, itemEventKey: JSON.stringify(events) });
    return this.withChildEvidence(events, { ...evidence, nativeEventId });
  }

  private rememberChildTurnId(notification: CodexNotification, childThreadId: string | undefined): void {
    const nativeTurnId = this.nativeTurnId(notification);
    if (notification.method !== "turn/started" || !childThreadId || !nativeTurnId) return;
    this.retainChildThread(childThreadId);
    this.childTurnIdByThreadId.set(childThreadId, nativeTurnId);
  }

  private async mapChildTurnStarted(context: ChildNotificationContext): Promise<CodexMappedEvent[]> {
    const { childThreadId, parentCollaborationItemId, nativeTurnId } = context;
    if (!childThreadId || !parentCollaborationItemId || !nativeTurnId) return [];
    const startKey = `${childThreadId}:${nativeTurnId}`;
    if (this.emittedChildTurnStarts.has(startKey)) return [];
    this.emittedChildTurnStarts.add(startKey);
    this.childAssistantTextByThreadId.delete(childThreadId);
    this.childAssistantItemIdByThreadId.delete(childThreadId);
    this.clearChildAssistantItemBuffers(childThreadId);
    const prompt = this.childTurnPrompt(childThreadId, parentCollaborationItemId);
    const evidence = { nativeThreadId: childThreadId, nativeTurnId, parentCollaborationItemId };
    const turnStarted: CodexMappedEvent = { type: AgentEventType.TurnStarted, threadId: this.threadId, codexChild: { ...evidence, ...(prompt ? { prompt } : {}), nativeEventId: this.childNativeEventId("turnStarted", evidence) } };
    const events: CodexMappedEvent[] = [turnStarted];
    for (const pending of this.drainChildNotificationsBeforeTurn(childThreadId)) {
      events.push(...await this.mapChildThreadNotification(pending));
    }
    return events;
  }

  private childTurnPrompt(childThreadId: string, parentCollaborationItemId: string): string | undefined {
    const prompt = this.pendingChildPromptByThreadId.get(childThreadId) ?? this.stringField(this.spawnAgentToolInputById.get(parentCollaborationItemId) ?? {}, "prompt");
    this.pendingChildPromptByThreadId.delete(childThreadId);
    return prompt;
  }

  private async mapChildCommandOutputDelta(notification: CodexNotification): Promise<CodexMappedEvent[]> {
    const { itemId, delta } = notification.params as { itemId?: string; delta?: string };
    if (itemId && delta) await this.commandOutputBuffer(itemId).append(delta);
    return [];
  }

  private async mapChildAssistantDelta(notification: CodexNotification, context: ChildNotificationContext): Promise<CodexMappedEvent[]> {
    const params = notification.params as { itemId?: unknown; delta?: string };
    const itemId = typeof params.itemId === "string" ? params.itemId : undefined;
    const delta = params.delta ?? "";
    if (context.childThreadId && itemId) this.childAssistantItemIdByThreadId.set(context.childThreadId, itemId);
    await this.appendChildAssistantText(context.childThreadId, delta);
    if (!context.childThreadId || !context.parentCollaborationItemId || !itemId || !delta) return [];
    return this.withChildEvidence([
      { type: AgentEventType.TextDelta, threadId: this.threadId, delta, isFinalResponse: false },
    ], {
      nativeThreadId: context.childThreadId,
      ...(context.nativeTurnId ? { nativeTurnId: context.nativeTurnId } : {}),
      parentCollaborationItemId: context.parentCollaborationItemId,
      nativeItemId: itemId,
      itemEventKey: "stream",
      nativeEventId: this.nextChildAssistantTextEventId(context.childThreadId, itemId, context.parentCollaborationItemId),
    });
  }

  private mapChildError(notification: CodexNotification, context: ChildNotificationContext): CodexMappedEvent[] {
    const { childThreadId, parentCollaborationItemId, nativeTurnId } = context;
    if (!childThreadId || !parentCollaborationItemId || !nativeTurnId) return [];
    const params = notification.params as { error?: { message?: unknown } };
    const error = typeof params.error?.message === "string" ? params.error.message : "Unknown child error";
    return this.withChildEvidence([{ type: AgentEventType.Error, threadId: this.threadId, error, failure: { kind: "fatal" } }], { nativeThreadId: childThreadId, nativeTurnId, parentCollaborationItemId, nativeItemId: "turn-error", itemEventKey: "error", outcome: "errored" });
  }

  private async mapChildItemStarted(notification: CodexNotification, context: ChildNotificationContext): Promise<CodexMappedEvent[]> {
    const item = (notification.params as { item?: CompletedItem }).item;
    const itemId = typeof item?.id === "string" ? item.id : undefined;
    if (!item || !itemId) return this.consumeChildItemNotification(notification.method, item?.type);
    if (item.type === "subAgentActivity") return this.withChildNotificationEvidence(await this.mapSubAgentActivityStart(item, itemId, true, notification), context, itemId, "started");
    if (item.type === "collabAgentToolCall") return await this.mapChildCollabStarted(item, itemId, notification, context);
    return this.mapChildToolStarted(item, itemId, notification, context);
  }

  private async mapChildCollabStarted(item: CompletedItem, itemId: string, notification: CodexNotification, context: ChildNotificationContext): Promise<CodexMappedEvent[]> {
    if (this.isWaitCollab(item)) return [];
    this.rememberPendingChildPrompt(item);
    this.collabToolUseFromStartIds.add(itemId);
    await this.prepareChildSpawnStart(item, itemId, notification);
    if (this.emittedAgentToolUseIds.has(itemId)) return [];
    this.emittedAgentToolUseIds.add(itemId);
    return this.withChildNotificationEvidence([this.buildCollabToolUseEvent(item, itemId, notification)], context, itemId, "started");
  }

  private async prepareChildSpawnStart(item: CompletedItem, itemId: string, notification: CodexNotification): Promise<void> {
    if (!this.isSpawnAgentCollab(item)) return;
    this.rememberChildSpawnEvidence(itemId, this.childSpawnEvidenceFromNotification(notification, itemId, "started"));
    this.openSpawnAgentIds.add(itemId);
    if (await this.registerCollabReceiverThreads(itemId, item, true) === 0) this.openSpawnAgentIds.delete(itemId);
  }

  private mapChildToolStarted(item: CompletedItem, itemId: string, notification: CodexNotification, context: ChildNotificationContext): CodexMappedEvent[] {
    if (!TOOL_LIKE_ITEM_TYPES.has(item.type) || item.type === "webSearch") return this.consumeChildItemNotification(notification.method, item.type);
    const toolUse = this.startedToolUse(item, itemId, notification, context);
    if (!toolUse) return this.consumeChildItemNotification(notification.method, item.type);
    return this.withChildNotificationEvidence([toolUse], context, itemId, "started");
  }

  private async mapChildItemCompleted(notification: CodexNotification, context: ChildNotificationContext): Promise<CodexMappedEvent[]> {
    const item = (notification.params as { item?: CompletedItem }).item;
    const itemId = typeof item?.id === "string" ? item.id : undefined;
    if (!item) return this.consumeChildItemNotification(notification.method, undefined);
    if (item.type === "subAgentActivity" && itemId) return this.withChildNotificationEvidence(await this.mapSubAgentActivityStart(item, itemId, false, notification), context, itemId, "completed");
    if (this.childCompletedItemMaps(item.type)) return this.withChildNotificationEvidence(await this.mapItemCompleted(item, notification, "child"), context, itemId, "completed");
    if (item.type === "agentMessage" || item.type === "message") return await this.mergeChildCompletedMessage(item, itemId, context);
    return this.consumeChildItemNotification(notification.method, item.type);
  }

  private childCompletedItemMaps(itemType: CompletedItem["type"]): boolean {
    return new Set(["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "function_call", "reasoning", "collabAgentToolCall"]).has(itemType);
  }

  private async mergeChildCompletedMessage(item: CompletedItem, itemId: string | undefined, context: ChildNotificationContext): Promise<CodexMappedEvent[]> {
    if (context.childThreadId && itemId) this.childAssistantItemIdByThreadId.set(context.childThreadId, itemId);
    const content = this.completedMessageText(item);
    await this.mergeChildAssistantFullText(context.childThreadId, content);
    const streamed = context.childThreadId && itemId
      ? this.childAssistantTextEventCountByItemId.has(`${context.childThreadId}:${itemId}`)
      : false;
    if (!itemId || !content) return [];
    return this.withChildNotificationEvidence([
      { type: AgentEventType.Message, threadId: this.threadId, content, tokens: null },
    ], context, itemId, streamed ? "stream-complete" : "completed");
  }

  private withChildNotificationEvidence(events: CodexMappedEvent[], context: ChildNotificationContext, nativeItemId: string | undefined, itemEventKey: string): CodexMappedEvent[] {
    const { childThreadId, parentCollaborationItemId, nativeTurnId } = context;
    if (!childThreadId || !parentCollaborationItemId) return events;
    return this.withChildEvidence(events, { nativeThreadId: childThreadId, ...(nativeTurnId ? { nativeTurnId } : {}), parentCollaborationItemId, ...(nativeItemId ? { nativeItemId, itemEventKey } : {}) });
  }

  private consumeChildItemNotification(method: string, itemType: string | undefined): CodexMappedEvent[] {
    logger.debug("Codex child thread notification consumed", { method, itemType });
    return [];
  }

  private async mapChildTurnCompleted(notification: CodexNotification, context: ChildNotificationContext): Promise<CodexMappedEvent[]> {
    const { childThreadId } = context;
    const collabId = childThreadId ? this.collabReceiverThreadToCollabId.get(childThreadId) : undefined;
    const turn = (notification.params as { turn?: { status?: string; error?: { message?: string } } }).turn;
    const output = this.childTurnOutput(childThreadId, turn?.error?.message);
    const completion = await this.completeSpawnAgent(collabId, output, turn?.status === "failed");
    if (collabId) this.childSpawnEvidenceByCollabId.delete(collabId);
    return [...this.childTurnCompletionEvents(context, output, turn?.status), ...completion];
  }

  private childTurnOutput(childThreadId: string | undefined, errorMessage: string | undefined): string | BoundedToolOutputBuffer {
    if (!childThreadId) return errorMessage ?? "";
    return this.childAssistantTextByThreadId.get(childThreadId) ?? errorMessage ?? "";
  }

  private childTurnCompletionEvents(context: ChildNotificationContext, output: string | BoundedToolOutputBuffer, status: string | undefined): CodexMappedEvent[] {
    const { childThreadId, parentCollaborationItemId, nativeTurnId } = context;
    if (!childThreadId || !parentCollaborationItemId || !nativeTurnId) return [];
    const childOutput = output instanceof BoundedToolOutputBuffer ? output.retainedText() : output;
    const streamedItemId = this.childAssistantItemIdByThreadId.get(childThreadId);
    const evidence = { nativeThreadId: childThreadId, nativeTurnId, parentCollaborationItemId, outcome: this.childTurnOutcome(status), nativeItemId: streamedItemId ?? nativeTurnId, itemEventKey: streamedItemId ? "stream" : "completed" } as const;
    const events = childOutput && !streamedItemId
      ? this.withChildEvidence([{ type: AgentEventType.Message, threadId: this.threadId, content: childOutput, tokens: null }], evidence)
      : [];
    return [...events, ...this.withChildEvidence([{ type: AgentEventType.TurnComplete, threadId: this.threadId, reason: this.childTurnReason(status), costUsd: null, tokensIn: 0, tokensOut: 0 }], evidence)];
  }

  private childTurnOutcome(status: string | undefined): "completed" | "errored" | "interrupted" {
    if (status === "failed") return "errored";
    return status === "interrupted" ? "interrupted" : "completed";
  }

  private childTurnReason(status: string | undefined): "completed" | "failed" | "interrupted" {
    if (status === "failed") return "failed";
    return status === "interrupted" ? "interrupted" : "completed";
  }

  /** Convert a native Codex goal into Mcode's provider-neutral goal state. */
  private mapThreadGoal(goal: ThreadGoal, turnId?: string | null): GoalState {
    return {
      threadId: this.threadId,
      objective: goal.objective,
      status: goal.status,
      tokenBudget: goal.tokenBudget,
      tokensUsed: goal.tokensUsed,
      timeUsedSeconds: goal.timeUsedSeconds,
      createdAt: goal.createdAt,
      updatedAt: goal.updatedAt,
      providerId: "codex",
      source: "codex",
      turnId: turnId ?? null,
      controls: {
        canInspect: true,
        canClear: goal.status !== "complete",
      },
    };
  }

  /**
   * Registers Codex receiver child threads so later notifications on those threads
   * nest under the matching `collabAgentToolCall` Agent row.
   */
  private async registerCollabReceiverThreads(
    collabId: string,
    item: CompletedItem,
    requireTurnEvidence = false,
  ): Promise<number> {
    const receiverThreadIds = this.receiverThreadIds(item);
    for (const id of receiverThreadIds) {
      await this.registerReceiverThread(collabId, id);
      if (requireTurnEvidence) this.strictChildTurnThreads.add(id);
    }
    return receiverThreadIds.size;
  }

  private receiverThreadIds(item: CompletedItem): Set<string> {
    const raw = item as unknown as Record<string, unknown>;
    const receiverThreadIds = new Set<string>();
    for (const id of this.nonEmptyStrings(raw.receiverThreadIds)) receiverThreadIds.add(id);
    for (const id of this.agentStateThreadIds(raw.agentsStates)) receiverThreadIds.add(id);
    return receiverThreadIds;
  }

  private nonEmptyStrings(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value.flatMap((entry) => {
      if (typeof entry !== "string") return [];
      const trimmed = entry.trim();
      return trimmed.length > 0 ? [trimmed] : [];
    });
  }

  private agentStateThreadIds(value: unknown): string[] {
    if (!value || typeof value !== "object") return [];
    return Object.keys(value as Record<string, unknown>).flatMap((id) => this.nonEmptyStrings([id]));
  }

  /** Registers one child thread and replays mutations that arrived before its parent activity. */
  private async registerReceiverThread(agentToolCallId: string, childThreadId: string): Promise<void> {
    this.retainChildThread(childThreadId);
    this.collabReceiverThreadToCollabId.set(childThreadId, agentToolCallId);
    const pending = this.earlyChildNotificationsByThread.get(childThreadId);
    if (pending) {
      this.earlyChildNotificationsByThread.delete(childThreadId);
      this.earlyChildNotificationCount -= pending.length;
      for (const notification of pending) {
        this.replayedChildEvents.push(...await this.mapChildThreadNotification(notification));
      }
    }
  }

  private retainChildThread(childThreadId: string): void {
    this.retainedChildThreadIds.delete(childThreadId);
    this.retainedChildThreadIds.set(childThreadId, null);
    while (this.retainedChildThreadIds.size > MAX_RETAINED_CHILD_THREADS) {
      const oldest = this.retainedChildThreadIds.keys().next().value as string | undefined;
      if (!oldest) break;
      this.retainedChildThreadIds.delete(oldest);
      this.childTurnIdByThreadId.delete(oldest);
      this.collabReceiverThreadToCollabId.delete(oldest);
      this.strictChildTurnThreads.delete(oldest);
      this.childAssistantTextByThreadId.delete(oldest);
      this.childAssistantItemIdByThreadId.delete(oldest);
      this.clearChildAssistantItemBuffers(oldest);
      this.pendingChildPromptByThreadId.delete(oldest);
      this.childThreadMetadataById.delete(oldest);
      const early = this.earlyChildNotificationsByThread.get(oldest);
      if (early) {
        this.earlyChildNotificationsByThread.delete(oldest);
        this.earlyChildNotificationCount -= early.length;
      }
      const beforeTurn = this.childNotificationsBeforeTurnByThread.get(oldest);
      if (beforeTurn) {
        this.childNotificationsBeforeTurnByThread.delete(oldest);
        this.childNotificationsBeforeTurnCount -= beforeTurn.length;
      }
      for (const startKey of this.emittedChildTurnStarts) {
        if (startKey.startsWith(`${oldest}:`)) this.emittedChildTurnStarts.delete(startKey);
      }
    }
  }

  private hasReceiverThreadMetadata(item: CompletedItem): boolean {
    const raw = item as unknown as Record<string, unknown>;
    return Array.isArray(raw.receiverThreadIds) || (raw.agentsStates != null && typeof raw.agentsStates === "object");
  }

  private shouldTrackCollabScope(item: CompletedItem, isSpawn: boolean, receiverCount: number): boolean {
    return !isSpawn || receiverCount > 0 || !this.hasReceiverThreadMetadata(item);
  }

  /** Returns the Codex collab tool name while tolerating older snake/camel shapes. */
  private collabToolKind(item: CompletedItem): string {
    const raw = item as unknown as Record<string, unknown>;
    return typeof item.tool === "string"
      ? item.tool
      : typeof raw.toolKind === "string"
        ? raw.toolKind
        : typeof raw.tool_kind === "string"
          ? raw.tool_kind
          : "collab";
  }

  /** True when a Codex collab item is the parent-side wait plumbing. */
  private isWaitCollab(item: CompletedItem): boolean {
    return this.collabToolKind(item) === "wait";
  }

  /** True when a Codex collab item dispatches an actual sub-agent. */
  private isSpawnAgentCollab(item: CompletedItem): boolean {
    const kind = this.collabToolKind(item);
    return kind === "spawnAgent" || kind === "spawn_agent";
  }

  /** Returns a trimmed string field from loose Codex protocol item shapes. */
  private stringField(raw: Record<string, unknown>, key: string): string | undefined {
    const value = raw[key];
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  /** Compact row label derived from the task prompt. */
  private promptDescription(prompt: string): string {
    const lines = prompt
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const firstLine = CODEX_TASK_NAME_LINE.test(lines[0] ?? "")
      ? (lines[1] ?? lines[0] ?? prompt.trim())
      : (lines[0] ?? prompt.trim());
    return firstLine.length <= 80 ? firstLine : `${firstLine.slice(0, 80)}...`;
  }

  /** Reads the task identity convention used by Codex child prompts. */
  private taskNameFromPrompt(prompt: string | undefined): string | undefined {
    if (!prompt) return undefined;
    const namedChild = prompt.trimStart().match(CODEX_NAMED_CHILD_PROMPT)?.[1];
    if (namedChild) return namedChild;
    const firstLine = prompt
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    return firstLine?.match(CODEX_TASK_NAME_LINE)?.[1];
  }

  /** Metadata shared by Codex spawn `ToolUse` and its late `ToolResult`. */
  private buildCollabToolInput(item: CompletedItem): Record<string, unknown> {
    const raw = item as unknown as Record<string, unknown>;
    const kind = this.collabToolKind(item);
    const prompt = this.stringField(raw, "prompt");
    const senderThreadId = this.stringField(raw, "senderThreadId")?.slice(0, 512);
    const receiverThreadIds = this.normalizedReceiverThreadIds(raw.receiverThreadIds);
    const childMetadata = this.singleChildMetadata(receiverThreadIds);
    return this.collabToolInputFromDetails({
      kind,
      prompt,
      senderThreadId,
      receiverThreadIds,
      isSpawn: this.isSpawnAgentCollab(item),
      taskName: this.stringField(raw, "task_name") ?? this.taskNameFromPrompt(prompt) ?? childMetadata?.agentName,
      model: this.stringField(raw, "model") ?? childMetadata?.model,
      reasoningEffort: this.stringField(raw, "reasoningEffort") ?? this.stringField(raw, "reasoning_effort") ?? childMetadata?.reasoningEffort,
    });
  }

  private singleChildMetadata(receiverThreadIds: string[]): Record<string, string> | undefined {
    return receiverThreadIds.length === 1 ? this.childThreadMetadataById.get(receiverThreadIds[0]!) : undefined;
  }

  private collabToolInputFromDetails(details: {
    kind: string;
    prompt: string | undefined;
    senderThreadId: string | undefined;
    receiverThreadIds: string[];
    isSpawn: boolean;
    taskName: string | undefined;
    model: string | undefined;
    reasoningEffort: string | undefined;
  }): Record<string, unknown> {
    const input: Record<string, unknown> = { codexCollabKind: details.kind };
    this.addInputField(input, "agentName", details.taskName);
    this.addPromptFields(input, details.prompt);
    this.addInputField(input, "model", details.model);
    this.addInputField(input, "reasoningEffort", details.reasoningEffort);
    if (!details.isSpawn) this.addInputField(input, "senderThreadId", details.senderThreadId);
    if (details.receiverThreadIds.length > 0) input.receiverThreadIds = details.receiverThreadIds;
    return input;
  }

  private addInputField(input: Record<string, unknown>, key: string, value: string | undefined): void {
    if (value) input[key] = value;
  }

  private addPromptFields(input: Record<string, unknown>, prompt: string | undefined): void {
    if (!prompt) return;
    input.description = this.promptDescription(prompt);
    input.prompt = prompt.slice(0, 32_768);
  }

  private normalizedReceiverThreadIds(value: unknown): string[] {
    return [...new Set(this.nonEmptyStrings(value).map((id) => id.slice(0, 512)))].slice(0, 32);
  }

  /** Associates a parent follow-up prompt with the next turn of its exact child receiver. */
  private rememberPendingChildPrompt(item: CompletedItem): void {
    if (this.isSpawnAgentCollab(item) || this.isWaitCollab(item)) return;
    const raw = item as unknown as Record<string, unknown>;
    const prompt = this.stringField(raw, "prompt");
    if (!prompt) return;
    for (const childThreadId of this.normalizedReceiverThreadIds(raw.receiverThreadIds)) {
      if (this.collabReceiverThreadToCollabId.has(childThreadId)) {
        this.pendingChildPromptByThreadId.set(childThreadId, prompt.slice(0, 32_768));
      }
    }
  }

  /** Merges any newly-arrived spawn metadata for later child/wait completion. */
  private mergeSpawnAgentToolInput(collabId: string, item: CompletedItem): Record<string, unknown> {
    const existing = this.spawnAgentToolInputById.get(collabId) ?? {};
    const next = { ...existing, ...this.buildCollabToolInput(item) };
    this.spawnAgentToolInputById.set(collabId, next);
    return next;
  }

  /** Applies resolved model settings carried by a completed native spawn item. */
  private applySpawnItemMetadata(item: CompletedItem): CodexMappedEvent[] {
    const raw = item as unknown as Record<string, unknown>;
    const model = this.stringField(raw, "model");
    const reasoningEffort =
      this.stringField(raw, "reasoningEffort")
      ?? this.stringField(raw, "reasoning_effort");
    if (!model || !reasoningEffort) return [];

    return [...this.receiverThreadIds(item)].flatMap((childThreadId) => (
      this.applyChildThreadMetadataInternal(childThreadId, { model, reasoningEffort })
    ));
  }

  /** Maps native Codex sub-agent activity to Agent and persisted lifecycle records. */
  private async mapSubAgentActivityStart(
    item: CompletedItem,
    toolCallId: string,
    includeInteractions: boolean,
    notification?: CodexNotification,
  ): Promise<CodexMappedEvent[]> {
    const activity = this.subAgentActivityDetails(item, notification);
    if (!activity) return [];
    if (item.kind === "interacted") return includeInteractions ? await this.mapSubAgentInteraction(toolCallId, activity) : [];
    if (item.kind !== "started") return [];
    return await this.mapSubAgentStart(toolCallId, activity, includeInteractions, notification);
  }

  private subAgentActivityDetails(item: CompletedItem, notification?: CodexNotification): {
    agentThreadId: string;
    agentPath: string;
    agentName: string;
    sourceAgentToolCallId: string | undefined;
    sourceAgentName: string | undefined;
  } | undefined {
    const agentThreadId = this.stringField(item, "agentThreadId");
    const agentPath = this.stringField(item, "agentPath");
    if (!agentThreadId || !agentPath) return undefined;
    const sourceAgentToolCallId = this.notificationSourceAgentToolCallId(notification);
    const sourceToolInput = sourceAgentToolCallId ? this.spawnAgentToolInputById.get(sourceAgentToolCallId) : undefined;
    return {
      agentThreadId,
      agentPath,
      agentName: agentPath.split("/").filter(Boolean).pop() ?? agentPath,
      sourceAgentToolCallId,
      sourceAgentName: sourceToolInput ? this.stringField(sourceToolInput, "agentName") : undefined,
    };
  }

  private notificationSourceAgentToolCallId(notification: CodexNotification | undefined): string | undefined {
    const notificationThreadId = notification ? this.notificationThreadId(notification) : undefined;
    return notificationThreadId ? this.collabReceiverThreadToCollabId.get(notificationThreadId) : undefined;
  }

  private async mapSubAgentInteraction(
    toolCallId: string,
    activity: { agentName: string; agentPath: string; sourceAgentToolCallId: string | undefined; sourceAgentName: string | undefined },
  ): Promise<CodexMappedEvent[]> {
    this.subagentInteractionSequence += 1;
    const lifecycleToolCallId = `subagent-activity:${toolCallId.slice(0, MAX_LIFECYCLE_PARENT_ID_LENGTH)}:${this.subagentInteractionSequence}`;
    const toolInput: Record<string, unknown> = { lifecycle: "updated", agentName: activity.agentName, agentPath: activity.agentPath };
    this.addInputField(toolInput, "sourceAgentName", activity.sourceAgentName);
    this.addInputField(toolInput, "sourceAgentToolCallId", activity.sourceAgentToolCallId);
    return [{ type: AgentEventType.ToolUse, threadId: this.threadId, toolCallId: lifecycleToolCallId, toolName: SUBAGENT_LIFECYCLE_TOOL_NAME, toolInput, parentToolCallId: toolCallId }, await this.toolResultEvent({ toolCallId: lifecycleToolCallId, output: "", isError: false })];
  }

  private async mapSubAgentStart(
    toolCallId: string,
    activity: { agentThreadId: string; agentPath: string; agentName: string; sourceAgentToolCallId: string | undefined },
    includeInteractions: boolean,
    notification: CodexNotification | undefined,
  ): Promise<CodexMappedEvent[]> {
    const toolInput = { codexCollabKind: "spawnAgent", agentName: activity.agentName, agentPath: activity.agentPath, description: activity.agentName, receiverThreadIds: [activity.agentThreadId], ...this.childThreadMetadataById.get(activity.agentThreadId) };
    this.spawnAgentToolInputById.set(toolCallId, toolInput);
    await this.rememberSubAgentStart(activity, toolCallId, includeInteractions, notification);
    if (this.emittedAgentToolUseIds.has(toolCallId)) return [];
    this.collabToolUseFromStartIds.add(toolCallId);
    this.emittedAgentToolUseIds.add(toolCallId);
    return [this.subAgentToolUseEvent(toolCallId, toolInput, activity, includeInteractions, notification)];
  }

  private async rememberSubAgentStart(
    activity: { agentThreadId: string; sourceAgentToolCallId: string | undefined },
    toolCallId: string,
    includeInteractions: boolean,
    notification: CodexNotification | undefined,
  ): Promise<void> {
    if (activity.sourceAgentToolCallId) this.parentAgentToolCallIdById.set(toolCallId, activity.sourceAgentToolCallId);
    this.rememberChildSpawnEvidence(toolCallId, this.childSpawnEvidenceFromNotification(notification, toolCallId, includeInteractions ? "started" : "completed"));
    this.openSpawnAgentIds.add(toolCallId);
    await this.registerReceiverThread(toolCallId, activity.agentThreadId);
  }

  private subAgentToolUseEvent(
    toolCallId: string,
    toolInput: Record<string, unknown>,
    activity: { agentThreadId: string; sourceAgentToolCallId: string | undefined },
    includeInteractions: boolean,
    notification: CodexNotification | undefined,
  ): CodexMappedEvent {
    const parentToolCallId = activity.sourceAgentToolCallId;
    const nativeTurnId = notification ? this.nativeTurnId(notification) : undefined;
    return {
      type: AgentEventType.ToolUse,
      threadId: this.threadId,
      toolCallId,
      toolName: "Agent",
      toolInput,
      ...(parentToolCallId ? { parentToolCallId } : {}),
      ...(parentToolCallId ? { codexChild: { nativeThreadId: activity.agentThreadId, ...(nativeTurnId ? { nativeTurnId } : {}), parentCollaborationItemId: parentToolCallId, nativeItemId: toolCallId, itemEventKey: includeInteractions ? "started" : "completed" } } : {}),
    };
  }

  /** Stores authoritative child-thread settings and updates any mapped Agent row. */
  private mapThreadSettingsUpdated(params: Record<string, unknown>): CodexMappedEvent[] {
    const childThreadId = params.threadId;
    const settings = params.threadSettings;
    if (typeof childThreadId !== "string" || !childThreadId || !settings || typeof settings !== "object" || Array.isArray(settings)) return [];

    const record = settings as Record<string, unknown>;
    const model = this.stringField(record, "model");
    const reasoningEffort = this.stringField(record, "effort");
    if (!model && !reasoningEffort) return [];
    return this.applyChildThreadMetadataInternal(childThreadId, {
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    });
  }

  /** Applies authoritative child-thread metadata and returns runtime events. */
  applyChildThreadMetadata(
    childThreadId: string,
    metadata: { identity?: string; model?: string; reasoningEffort?: string; parentMessage?: string },
  ): ProviderRuntimeEvent[] {
    return this.applyChildThreadMetadataInternal(childThreadId, metadata)
      .map((event) => this.toRuntimeEvent(event));
  }

  /** Applies authoritative child-thread model settings to the matching Agent row. */
  private applyChildThreadMetadataInternal(
    childThreadId: string,
    metadata: { identity?: string; model?: string; reasoningEffort?: string; parentMessage?: string },
  ): CodexMappedEvent[] {
    const parentMessage = this.normalizedParentMessage(metadata.parentMessage);
    if (!childThreadId || !this.hasChildThreadMetadata(metadata, parentMessage)) return [];
    const storedMetadata = this.updatedChildMetadata(childThreadId, metadata, parentMessage);
    this.childThreadMetadataById.set(childThreadId, storedMetadata);
    const toolCallId = this.collabReceiverThreadToCollabId.get(childThreadId);
    const existingToolInput = toolCallId ? this.spawnAgentToolInputById.get(toolCallId) : undefined;
    if (!toolCallId || !existingToolInput) return [];
    const toolInput = this.updatedSpawnToolInput(existingToolInput, metadata, parentMessage);
    this.spawnAgentToolInputById.set(toolCallId, toolInput);
    const completedResult = this.completedSpawnAgentResults.get(toolCallId);
    if (completedResult) return [{ ...completedResult, toolInput }];
    const toolUse = this.childMetadataToolUseEvent(toolCallId, toolInput);
    const evidence = this.childSpawnEvidenceByCollabId.get(toolCallId);
    return evidence ? this.withChildEvidence([toolUse], evidence) : [toolUse];
  }

  private normalizedParentMessage(parentMessage: string | undefined): string | undefined {
    return typeof parentMessage === "string" ? parentMessage.trim().slice(0, 32_768) : undefined;
  }

  private hasChildThreadMetadata(
    metadata: { identity?: string; model?: string; reasoningEffort?: string },
    parentMessage: string | undefined,
  ): boolean {
    return Boolean(metadata.identity || metadata.model || metadata.reasoningEffort || parentMessage);
  }

  private updatedChildMetadata(
    childThreadId: string,
    metadata: { identity?: string; model?: string; reasoningEffort?: string },
    parentMessage: string | undefined,
  ): Record<string, string> {
    const stored = { ...this.childThreadMetadataById.get(childThreadId) };
    this.addInputField(stored, "agentName", metadata.identity);
    this.addInputField(stored, "model", metadata.model);
    this.addInputField(stored, "reasoningEffort", metadata.reasoningEffort);
    this.addPromptFields(stored, parentMessage);
    return stored as Record<string, string>;
  }

  private updatedSpawnToolInput(
    existingToolInput: Record<string, unknown>,
    metadata: { identity?: string; model?: string; reasoningEffort?: string },
    parentMessage: string | undefined,
  ): Record<string, unknown> {
    const toolInput = { ...existingToolInput };
    this.addInputField(toolInput, "agentName", metadata.identity);
    this.addInputField(toolInput, "model", metadata.model);
    this.addInputField(toolInput, "reasoningEffort", metadata.reasoningEffort);
    if (!this.stringField(existingToolInput, "prompt")) this.addPromptFields(toolInput, parentMessage);
    return toolInput;
  }

  private childMetadataToolUseEvent(toolCallId: string, toolInput: Record<string, unknown>): CodexMappedEvent {
    const parentToolCallId = this.parentAgentToolCallIdById.get(toolCallId);
    return {
      type: AgentEventType.ToolUse,
      threadId: this.threadId,
      toolCallId,
      toolName: "Agent",
      toolInput,
      ...(parentToolCallId ? { parentToolCallId } : {}),
    };
  }

  /** Accumulates private child-thread final text without emitting it into the parent reply. */
  private async appendChildAssistantText(childThreadId: string | undefined, delta: string): Promise<void> {
    if (!childThreadId || !delta) return;
    await this.childAssistantBuffer(childThreadId).append(delta);
  }

  /** Stores a child-thread full-text snapshot as a delta against any streamed text. */
  private async mergeChildAssistantFullText(childThreadId: string | undefined, fullText: string): Promise<void> {
    if (!childThreadId || !fullText) return;
    const buffer = this.childAssistantBuffer(childThreadId);
    const prev = buffer.retainedText();
    if (buffer.isPreviewTruncated() && fullText.length >= prev.length) {
      await buffer.replaceWith(fullText);
      return;
    }
    if (fullText.length > prev.length && fullText.startsWith(prev)) {
      await buffer.replaceWith(fullText);
      return;
    }
    if (!prev.includes(fullText)) {
      await buffer.append(fullText);
    }
  }

  /** Reads completed-message text from the OpenAI Responses-style item shape. */
  private completedMessageText(item: CompletedItem): string {
    if (typeof item.text === "string") return item.text;
    const content = (item.content ?? []) as Array<{ type: string; text?: string }>;
    return content
      .filter((c) => c.type === "output_text" || c.type === "text")
      .map((c) => c.text ?? "")
      .join("");
  }

  /** Emits the spawn Agent ToolResult once; later child/wait completions are ignored. */
  private async completeSpawnAgent(
    collabId: string | undefined,
    output: string | BoundedToolOutputBuffer | undefined,
    isError = false,
    childEvidence?: CodexChildEvidence,
  ): Promise<CodexMappedEvent[]> {
    if (!collabId || this.completedSpawnAgentIds.has(collabId)) return [];
    if (!this.openSpawnAgentIds.has(collabId)) return [];
    this.completedSpawnAgentIds.add(collabId);
    this.openSpawnAgentIds.delete(collabId);
    this.popCollabFromScopeStack(collabId);
    const rawResult = await this.toolResultEvent({ toolCallId: collabId, output, isError });
    // Child metadata can arrive while the artifact flushes.
    const toolInput = this.spawnAgentToolInputById.get(collabId);
    if (toolInput && Object.keys(toolInput).length > 0) rawResult.toolInput = toolInput;
    const evidence = childEvidence ?? this.childSpawnEvidenceByCollabId.get(collabId);
    const result = evidence
      ? this.withChildEvidence([rawResult], { ...evidence, itemEventKey: "completed" })[0] as ToolResultAgentEvent
      : rawResult;
    this.completedSpawnAgentResults.set(collabId, result);
    return [result];
  }

  /** Maps a `wait` collab's per-child state payload into Agent ToolResults. */
  private async mapWaitStates(item: CompletedItem): Promise<CodexMappedEvent[]> {
    const raw = item as unknown as Record<string, unknown>;
    const agentsStates = raw.agentsStates;
    if (!agentsStates || typeof agentsStates !== "object") return [];
    const events: CodexMappedEvent[] = [];
    for (const [childThreadId, state] of Object.entries(agentsStates as Record<string, unknown>)) {
      events.push(...await this.mapWaitState(childThreadId, state));
    }
    return events;
  }

  private async mapWaitState(childThreadId: string, state: unknown): Promise<CodexMappedEvent[]> {
    if (!state || typeof state !== "object") return [];
    const record = state as Record<string, unknown>;
    const status = typeof record.status === "string" ? record.status : "";
    if (status !== "completed" && status !== "failed") return [];
    const message = typeof record.message === "string" ? record.message : this.childAssistantTextByThreadId.get(childThreadId) ?? "";
    return await this.completeSpawnAgent(this.collabReceiverThreadToCollabId.get(childThreadId), message, status === "failed");
  }

  /**
   * Parent collab id for nesting child `ToolUse` events. Codex receiver-thread notifications
   * resolve via
   * `collabReceiverThreadToCollabId`. Parent-thread tools use `collabScopeStack` only
   * when exactly one collab is open; parallel collabs on the parent thread omit stack
   * peek (same rule as Claude `getStackDerivedParentFallback`).
   */
  private nestingParentToolCallId(notification?: CodexNotification): string | undefined {
    if (notification) {
      const notifThread = this.notificationThreadId(notification);
      if (notifThread && this.classifyNotificationThread(notification) === "child") {
        return this.collabReceiverThreadToCollabId.get(notifThread);
      }
    }
    const stack = this.collabScopeStack;
    if (stack.length === 0) return undefined;
    if (stack.length > 1) return undefined;
    return stack[0];
  }

  /** Removes `id` from the collab stack (completion or defensive cleanup). */
  private popCollabFromScopeStack(collabId: string): void {
    if (this.collabScopeStack[this.collabScopeStack.length - 1] === collabId) {
      this.collabScopeStack.pop();
      return;
    }
    const idx = this.collabScopeStack.lastIndexOf(collabId);
    if (idx >= 0) this.collabScopeStack.splice(idx, 1);
  }

  /**
   * Builds the Agent `ToolUse` for a collab item (shared by `item/started` and legacy `item/completed`).
   */
  private buildCollabToolUseEvent(
    item: CompletedItem,
    toolCallId: string,
    notification?: CodexNotification,
  ): CodexMappedEvent {
    const nestParent = this.nestingParentToolCallId(notification);
    const toolInput = this.isSpawnAgentCollab(item)
      ? this.mergeSpawnAgentToolInput(toolCallId, item)
      : this.buildCollabToolInput(item);
    return {
      type: AgentEventType.ToolUse,
      threadId: this.threadId,
      toolCallId,
      toolName: "Agent",
      toolInput,
      ...(nestParent ? { parentToolCallId: nestParent } : {}),
    };
  }

  /** Parses Codex tool arguments without dropping malformed input. */
  private parseToolArguments(args: CompletedItem["arguments"]): Record<string, unknown> {
    if (typeof args === "string") {
      try { return JSON.parse(args) as Record<string, unknown>; }
      catch { return { arguments: args }; }
    }
    if (args && typeof args === "object") return args as Record<string, unknown>;
    return {};
  }

  /** Builds the running `ToolUse` row for non-Agent Codex tool-like items. */
  private buildToolUseEvent(
    item: CompletedItem,
    toolCallId: string,
    notification?: CodexNotification,
  ): Extract<CodexMappedEvent, { type: "toolUse" }> | undefined {
    const builders = {
      function_call: () => this.toolUse(toolCallId, typeof item.name === "string" ? item.name : "function", this.parseToolArguments(item.arguments), notification),
      commandExecution: () => ({ ...this.toolUse(toolCallId, "command_execution", this.commandToolInput(item), notification), ...this.commandMetadata(item) }),
      fileChange: () => this.toolUse(toolCallId, "file_change", this.fileChangeToolInput(item), notification),
      mcpToolCall: () => this.toolUse(toolCallId, this.mcpToolName(item), this.parseToolArguments(item.arguments), notification),
      dynamicToolCall: () => this.toolUse(toolCallId, item.name ?? "dynamic_tool", this.parseToolArguments(item.arguments), notification),
    };
    return dispatchNativeHandler<Extract<CodexMappedEvent, { type: "toolUse" }>>(builders, item.type);
  }

  private toolUse(toolCallId: string, toolName: string, toolInput: Record<string, unknown>, notification?: CodexNotification): Extract<CodexMappedEvent, { type: "toolUse" }> {
    const parentToolCallId = this.nestingParentToolCallId(notification);
    return { type: AgentEventType.ToolUse, threadId: this.threadId, toolCallId, toolName, toolInput, ...(parentToolCallId ? { parentToolCallId } : {}) };
  }

  private commandToolInput(item: CompletedItem): Record<string, unknown> {
    return typeof item.command === "string" && item.command.length > 0 ? { command: item.command } : {};
  }

  private commandMetadata(item: CompletedItem): { kind: ToolKind; subject: ToolSubject } {
    const actions = item.commandActions ?? [];
    if (actions.length > 0 && actions.every(action => action.type === "read")) {
      return { kind: "read", subject: { paths: actions.map(action => action.path).slice(0, 256) } };
    }
    if (actions.length > 0 && actions.every(action => action.type === "listFiles")) {
      return { kind: "list", subject: { paths: actions.flatMap(action => action.path === null ? [] : [action.path]).slice(0, 256) } };
    }
    if (actions.length > 0 && actions.every(action => action.type === "search")) {
      const patterns = [...new Set(actions.flatMap(action => action.query === null ? [] : [action.query]))];
      return { kind: "search", subject: patterns.length ? { pattern: patterns.join("\n") } : {} };
    }
    return { kind: "shell", subject: toolSubject("shell", this.commandToolInput(item)) };
  }

  private fileChangeToolInput(item: CompletedItem): Record<string, unknown> {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    if (changes.length === 0) return {};
    return {
      files: changes.map((change) => change.path).filter(Boolean).join(", "),
      changes: changes.filter((change) => typeof change.path === "string" && change.path.length > 0).slice(0, 256).map((change) => ({ path: change.path, kind: change.kind, ...(change.diff !== undefined ? { diff: change.diff } : {}) })),
    };
  }

  private mcpToolName(item: CompletedItem): string {
    return `mcp:${item.server ?? ""}/${item.tool ?? item.name ?? "unknown"}`;
  }

  /** Stable enough for same-turn start/completion enrichment checks. */
  private toolUseSignature(event: CodexMappedEvent): string {
    if (event.type !== AgentEventType.ToolUse) return "";
    return JSON.stringify({
      toolName: event.toolName,
      kind: event.kind,
      subject: event.subject,
      toolInput: event.toolInput,
      parentToolCallId: event.parentToolCallId ?? null,
    });
  }

  /** Returns true when completion has new ToolUse details worth broadcasting. */
  private shouldEmitCompletionToolUse(toolCallId: string, event: CodexMappedEvent | undefined): event is CodexMappedEvent {
    if (!event) return false;
    const started = this.startedToolUseSignatures.get(toolCallId);
    this.startedToolUseSignatures.delete(toolCallId);
    return started == null || started !== this.toolUseSignature(event);
  }

  private assistantItemId(notification: CodexNotification, item?: CompletedItem): string {
    const paramsId = "itemId" in notification.params ? notification.params.itemId : undefined;
    const nativeId = typeof item?.id === "string" && item.id.length > 0 ? item.id : paramsId;
    if (typeof nativeId === "string" && nativeId.length > 0) return this.resolveAssistantNativeItemId(nativeId);
    const current = this.currentAssistantItemId;
    if (current && this.assistantItems.get(current)?.status === "open") return current;
    return `${FALLBACK_ASSISTANT_ITEM_ID}:${++this.assistantFallbackSequence}`;
  }

  private resolveAssistantNativeItemId(nativeId: string): string {
    const alias = this.assistantItemAliases.get(nativeId);
    if (alias) return alias;
    const current = this.currentAssistantItemId;
    if (current?.startsWith(FALLBACK_ASSISTANT_ITEM_ID) && this.assistantItems.get(current)?.status === "open") {
      this.assistantItemAliases.set(nativeId, current);
      return current;
    }
    return nativeId;
  }

  private assistantTextItemId(itemId: string): string {
    return `assistant-text:${NodeCrypto.createHash("sha256").update(JSON.stringify([
      this.threadId, this.assistantIdentityScope, itemId,
    ])).digest("hex")}`;
  }

  private assistantItem(itemId: string, phase?: unknown) {
    let item = this.assistantItems.get(itemId);
    if (!item) {
      item = { text: "", phase: undefined, status: "open" };
      this.assistantItems.set(itemId, item);
    }
    if (phase === "commentary" || phase === "final_answer") item.phase = phase;
    return item;
  }

  private assistantTextFromCompletedItem(item: CompletedItem): string | undefined {
    if (Array.isArray(item.content)) return item.content
      .filter((part) => part.type === "output_text" || part.type === "text")
      .map((part) => part.text ?? "").join("");
    if (typeof item.text === "string") return item.text;
    return typeof item.output === "string" ? item.output : undefined;
  }

  private assistantBoundary(itemId: string, isFinalResponse: boolean): CodexMappedEvent {
    return { type: AgentEventType.AssistantMessageBoundary, threadId: this.threadId,
      textItemId: this.assistantTextItemId(itemId),
      content: this.assistantItems.get(itemId)?.text ?? "", isFinalResponse };
  }

  /** Close partial text on non-success paths, or promote the exact legacy success candidate. */
  drainPendingAssistantBoundary(isFinalResponse = false): CodexMappedEvent[] {
    const candidateId = this.legacyAssistantCandidateId;
    this.legacyAssistantCandidateId = undefined;
    if (isFinalResponse && candidateId && this.finalAssistantText === undefined) {
      this.finalAssistantText = this.assistantItems.get(candidateId)?.text;
      return [this.assistantBoundary(candidateId, true)];
    }
    return this.closeCurrentAssistantText(isFinalResponse);
  }

  private closeCurrentAssistantText(isFinalResponse: boolean): CodexMappedEvent[] {
    const itemId = this.currentAssistantItemId;
    const item = itemId ? this.assistantItems.get(itemId) : undefined;
    if (!itemId || !item || item.status !== "open") return [];
    item.status = "closed";
    const final = item.phase === "final_answer" || (isFinalResponse && item.phase === undefined && this.finalAssistantText === undefined);
    if (final) this.finalAssistantText = item.text;
    return [this.assistantBoundary(itemId, final)];
  }

  private drainAssistantBoundaryBeforeItem(nextItemId?: string): CodexMappedEvent[] {
    if (nextItemId && this.currentAssistantItemId === nextItemId) return [];
    return this.drainPendingAssistantBoundary(false);
  }

  private recordAssistantCompletion(item: CompletedItem, notification: CodexNotification): CodexMappedEvent[] {
    const itemId = this.assistantItemId(notification, item);
    const previous = this.assistantItems.get(itemId);
    const completedText = this.assistantTextFromCompletedItem(item);
    const phase = this.completedAssistantPhase(previous, item.phase);
    if (this.isDuplicateAssistantCompletion(previous, completedText, phase)) return [];
    const isCurrent = previous === undefined || previous.status === "open" || this.currentAssistantItemId === itemId;
    const events = this.closePreviousAssistantItem(itemId, previous);
    const state = this.assistantItem(itemId, phase);
    this.appendCompletedAssistantSuffix(events, state, itemId, completedText);
    state.status = "completed";
    if (isCurrent) this.currentAssistantItemId = itemId;
    events.push(this.assistantBoundary(itemId, state.phase === "final_answer"));
    this.classifyCompletedAssistantItem(events, state, itemId, isCurrent);
    return events;
  }

  private completedAssistantPhase(previous: CodexAssistantTextItem | undefined, phase: unknown): CodexAssistantTextItem["phase"] {
    if (previous?.status === "completed" && previous.phase === "final_answer") return previous.phase;
    return assistantPhase(phase) ?? previous?.phase;
  }

  private isDuplicateAssistantCompletion(previous: CodexAssistantTextItem | undefined, content: string | undefined,
    phase: CodexAssistantTextItem["phase"]): boolean {
    return previous?.status === "completed" && (content === undefined || content === previous.text) && phase === previous.phase;
  }

  private closePreviousAssistantItem(itemId: string, previous: CodexAssistantTextItem | undefined): CodexMappedEvent[] {
    return previous && previous.status !== "open" ? [] : this.drainAssistantBoundaryBeforeItem(itemId);
  }

  private appendCompletedAssistantSuffix(events: CodexMappedEvent[], state: CodexAssistantTextItem,
    itemId: string, completedText: string | undefined): void {
    const content = completedText ?? state.text;
    const delta = state.status === "open" && content.startsWith(state.text) ? content.slice(state.text.length) : "";
    state.text = content;
    if (delta) events.push({ type: AgentEventType.TextDelta, threadId: this.threadId,
      textItemId: this.assistantTextItemId(itemId), delta, isFinalResponse: state.phase === "final_answer" });
  }

  private classifyCompletedAssistantItem(events: CodexMappedEvent[], state: CodexAssistantTextItem,
    itemId: string, isCurrent: boolean): void {
    if (state.phase === "final_answer") {
      this.finalAssistantText = state.text;
      events.push({ type: AgentEventType.Message, threadId: this.threadId, content: state.text, tokens: null });
    } else if (state.phase === undefined && isCurrent) this.legacyAssistantCandidateId = itemId;
  }

  /**
   * Translates a single `CodexNotification` into zero or more `AgentEvent` objects.
   * Returns an empty array for silently consumed notification types.
   */
  async mapNotification(notification: unknown): Promise<ProviderRuntimeEvent[]> {
    return (await this.mapNotificationWithDisposition(notification)).events;
  }

  /** Dispatch once and return the content-free receipt from that actual execution. */
  async mapNotificationWithDisposition(input: unknown): Promise<{ events: ProviderRuntimeEvent[]; disposition: CodexNotificationDisposition }> {
    return await this.mapValidatedNotification(parseCodexNotification(input));
  }

  /** Dispatches the validated value supplied by CodexAppServer without parsing it again. */
  mapValidatedNotification(notification: CodexNotification | undefined): { events: ProviderRuntimeEvent[]; disposition: CodexNotificationDisposition } | Promise<{ events: ProviderRuntimeEvent[]; disposition: CodexNotificationDisposition }> {
    this.disposition = { kind: "state-only", reason: "native-state" };
    this.replayedChildEvents = [];
    const projection = notification ? this.mapNotificationInternal(notification) : this.malformedNotification();
    if (projection instanceof Promise) return projection.then((events) => this.completeNotificationMapping(notification, events));
    return this.completeNotificationMapping(notification, projection);
  }

  private completeNotificationMapping(notification: CodexNotification | undefined, projectedEvents: CodexMappedEvent[]) {
    const events = notification ? stampItemToolEvents(notification, projectedEvents) : projectedEvents;
    const mapped = this.dedupeChildEvents([...events, ...this.replayedChildEvents]).map((event) => this.toRuntimeEvent(event));
    if (mapped.some(({ event }) => event.type === AgentEventType.System && event.systemNotice?.kind === "diagnostic")) {
      this.disposition = this.diagnosticDisposition();
    } else if (mapped.length > 0) {
      this.disposition = { kind: "mapped" };
    }
    logger.debug("Codex notification disposition", { method: notification?.method ?? "invalid", ...this.disposition });
    return { events: mapped, disposition: this.disposition };
  }

  private disposition: CodexNotificationDisposition = { kind: "state-only", reason: "native-state" };

  private diagnosticDisposition(): CodexNotificationDisposition {
    return this.disposition.kind === "diagnostic" ? this.disposition : { kind: "diagnostic", reason: "unknown-notification" };
  }

  private malformedNotification(): CodexMappedEvent[] {
    this.disposition = { kind: "diagnostic", reason: "malformed-notification" };
    return [];
  }

  private readonly noticeSessionId = NodeCrypto.randomUUID();

  /** Identifies a new provider session without adding a transcript message. */
  sessionStartedEvent(): ProviderRuntimeEvent {
    return { event: {
      type: AgentEventType.System, threadId: this.threadId, subtype: "provider.session.started",
      systemNotice: { kind: "diagnostic", presentation: "timeline", scope: "session", sessionId: this.noticeSessionId },
    } };
  }

  private toRuntimeEvent(event: CodexMappedEvent): ProviderRuntimeEvent {
    const extension = this.runtimeExtension(event);
    return {
      event: withToolMetadata(this.rendererEvent(event)),
      ...(extension ? { extension } : {}),
      ...(event.planCapture ? { planCapture: event.planCapture } : {}),
    };
  }

  private runtimeExtension(event: CodexMappedEvent): ProviderRuntimeEvent["extension"] {
    const collaboration = this.collaborationEvidence(event);
    if (!event.codexChild && !collaboration) return undefined;
    return {
      providerId: "codex",
      kind: "codex-collaboration",
      ...(event.codexChild ? { child: event.codexChild } : {}),
      ...(collaboration ? { collaboration } : {}),
    };
  }

  private collaborationEvidence(event: CodexMappedEvent): CodexCollaborationEvidence | undefined {
    if (event.type !== AgentEventType.ToolUse && event.type !== AgentEventType.ToolResult) return undefined;
    const input = event.toolInput ?? {};
    const kind = this.stringField(input, "codexCollabKind");
    if (!kind) return undefined;
    const evidence: CodexCollaborationEvidence = { kind };
    this.addEvidenceField(evidence, "senderThreadId", this.stringField(input, "senderThreadId"));
    this.addEvidenceField(evidence, "prompt", this.stringField(input, "prompt"));
    this.addEvidenceField(evidence, "agentName", this.stringField(input, "agentName"));
    this.addEvidenceField(evidence, "agentPath", this.stringField(input, "agentPath"));
    this.addEvidenceField(evidence, "model", this.stringField(input, "model"));
    this.addEvidenceField(evidence, "reasoningEffort", this.stringField(input, "reasoningEffort"));
    const receiverThreadIds = this.nonEmptyStrings(input.receiverThreadIds);
    if (receiverThreadIds.length > 0) evidence.receiverThreadIds = receiverThreadIds;
    return evidence;
  }

  private addEvidenceField(evidence: CodexCollaborationEvidence, key: "senderThreadId" | "prompt" | "agentName" | "agentPath" | "model" | "reasoningEffort", value: string | undefined): void {
    if (value) evidence[key] = value;
  }

  private rendererEvent(event: CodexMappedEvent): AgentEvent {
    const { codexChild: _child, planCapture: _capture, ...genericEvent } = event;
    if (genericEvent.type !== AgentEventType.ToolUse && genericEvent.type !== AgentEventType.ToolResult) {
      return genericEvent;
    }
    const {
      codexCollabKind: _kind,
      senderThreadId: _senderThreadId,
      receiverThreadIds: _receiverThreadIds,
      prompt: _prompt,
      agentName: _agentName,
      agentPath: _agentPath,
      model: _model,
      reasoningEffort: _reasoningEffort,
      ...toolInput
    } = genericEvent.toolInput ?? {};
    const { toolInput: _nativeToolInput, ...eventWithoutToolInput } = genericEvent;
    if (genericEvent.type === AgentEventType.ToolUse) return { ...eventWithoutToolInput, toolInput } as AgentEvent;
    if (Object.keys(toolInput).length === 0) return eventWithoutToolInput as AgentEvent;
    return { ...eventWithoutToolInput, toolInput } as AgentEvent;
  }

  private mapNotificationInternal(notification: CodexNotification): CodexMappedEvent[] | Promise<CodexMappedEvent[]> {
    if (notification.method === "thread/settings/updated") {
      return this.mapDirectNotification(notification) ?? [];
    }
    return this.mapRoutedNotification(notification)
      ?? this.mapDirectNotification(notification)
      ?? this.mapMainNotification(notification);
  }

  private mapDirectNotification(notification: CodexNotification): CodexMappedEvent[] | Promise<CodexMappedEvent[]> | undefined {
    const notice = mapCodexNotice(notification, this.threadId, this.noticeSessionId);
    if (notice) return [notice];
    const handlers: Record<string, () => CodexMappedEvent[] | Promise<CodexMappedEvent[]>> = {
      "thread/settings/updated": () => this.mapThreadSettingsUpdated(notification.params),
      "item/autoApprovalReview/started": () => this.mapApprovalReviewStarted(notification),
      "item/autoApprovalReview/completed": () => this.mapApprovalReviewCompleted(notification),
      "autoApprovalReview/strictReviewRequired": () => this.mapStrictReviewRequired(notification),
    };
    return dispatchNativeHandler<CodexMappedEvent[] | Promise<CodexMappedEvent[]>>(handlers, notification.method);
  }

  private mapApprovalReviewStarted(notification: CodexNotification): CodexMappedEvent[] {
    const params = notification.params as { reviewId: string; turnId: string; targetItemId?: string | null };
    if (!this.showApprovalReview || params.turnId !== this.activeMainTurnId) return [];
    if (this.startedApprovalReviewIds.has(params.reviewId) || this.completedApprovalReviewIds.has(params.reviewId)) return [];
    this.startedApprovalReviewIds.add(params.reviewId);
    const toolCallId = `approval-review:${params.reviewId}`;
    return [{ type: AgentEventType.ToolUse, threadId: this.threadId, toolCallId, toolName: "Approval review", toolInput: {
      reviewId: params.reviewId, status: "reviewing", targetItemId: params.targetItemId ?? null,
    } }];
  }

  private async mapApprovalReviewCompleted(notification: CodexNotification): Promise<CodexMappedEvent[]> {
    const params = notification.params as { reviewId: string; turnId: string; review: { status: string } };
    if (!this.showApprovalReview || params.turnId !== this.activeMainTurnId) return [];
    if (!this.startedApprovalReviewIds.has(params.reviewId) || this.completedApprovalReviewIds.has(params.reviewId)) return [];
    const status = params.review.status;
    if (status === "inProgress") return [];
    this.completedApprovalReviewIds.add(params.reviewId);
    this.startedApprovalReviewIds.delete(params.reviewId);
    const outcome = status === "approved" ? "Approved" : status === "denied" ? "Denied" : status === "timedOut" ? "Review timed out" : "Review aborted";
    return [await this.toolResultEvent({ toolCallId: `approval-review:${params.reviewId}`, output: outcome, isError: status !== "approved", toolInput: {
      reviewId: params.reviewId, status,
    } })];
  }

  /** Sets the frozen dispatch policy before its native turn can emit review events. */
  setApprovalReviewVisible(visible: boolean): void {
    this.showApprovalReview = visible;
  }

  private mapStrictReviewRequired(notification: CodexNotification): CodexMappedEvent[] {
    const params = notification.params as { turnId: string };
    if (!this.showApprovalReview || params.turnId !== this.activeMainTurnId) return [];
    return this.notice("approval.review.manual-required", "Manual approval is required before Codex can continue.");
  }

  private boundedText(value: unknown, fallback: string): string {
    return typeof value === "string" && value.trim() ? value.trim().slice(0, 1_000) : fallback;
  }

  private notice(
    subtype: string,
    message: string,
  ): CodexMappedEvent[] {
    return [{
      type: AgentEventType.System,
      threadId: this.threadId,
      subtype,
      message: this.boundedText(message, "Codex reported an update."),
      systemNotice: {
        kind: "diagnostic",
        presentation: "timeline",
        scope: "turn",
        sessionId: this.noticeSessionId,
        noticeKey: NodeCrypto.createHash("sha256").update(this.noticeSessionId + subtype + message).digest("hex"),
      },
    }];
  }

  private noticeRecord(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  }

  private mapRoutedNotification(notification: CodexNotification): CodexMappedEvent[] | Promise<CodexMappedEvent[]> | undefined {
    const route = this.classifyNotificationThread(notification);
    if (route === "main") return undefined;
    if (route === "unknown") return this.mapUnknownThreadNotification(notification);
    return this.mapKnownChildNotification(notification);
  }

  private async mapUnknownThreadNotification(notification: CodexNotification): Promise<CodexMappedEvent[]> {
    const notice = await this.mapDirectNotification(notification);
    if (notice) return notice.map((event) => event.type === AgentEventType.System && event.systemNotice
      ? { ...event, systemNotice: { ...event.systemNotice, scope: "session", origin: "unattributed-thread" } }
      : event);
    if (this.bufferEligibleEarlyChildNotification(notification)) {
      this.disposition = { kind: "state-only", reason: "buffered-child" };
      return [];
    }
    this.disposition = { kind: "diagnostic", reason: "unattributed-thread" };
    return [];
  }

  private async mapKnownChildNotification(notification: CodexNotification): Promise<CodexMappedEvent[]> {
    const childThreadId = this.notificationThreadId(notification);
    if (this.markChildNativeNotification(notification)) {
      this.disposition = { kind: "ignored-with-reason", reason: "duplicate-child-notification" };
      return [];
    }
    if (this.shouldBufferChildNotificationBeforeTurn(notification, childThreadId)) {
      this.disposition = { kind: "state-only", reason: "buffered-child" };
      return [];
    }
    return await this.mapChildThreadNotification(notification);
  }

  private shouldBufferChildNotificationBeforeTurn(notification: CodexNotification, childThreadId: string | undefined): boolean {
    const hasTurnEvidence = notification.method === "item/started" || notification.method === "item/completed";
    if (!childThreadId || !hasTurnEvidence || !this.strictChildTurnThreads.has(childThreadId)) return false;
    if (this.bufferedChildTurnId(childThreadId)) return false;
    this.bufferChildNotificationBeforeTurn(notification);
    return true;
  }

  private mapMainNotification(notification: CodexNotification): CodexMappedEvent[] | Promise<CodexMappedEvent[]> {
    if (notification.method === "turn/completed") {
      const turnId = (notification.params as { turn?: { id?: string } }).turn?.id;
      if (this.activeMainTurnId && turnId && turnId !== this.activeMainTurnId) return [];
    }
    const lifecycle = this.mapMainLifecycleNotification(notification);
    if (lifecycle) return lifecycle;
    if (this.turnEnded && TURN_CONTENT_METHODS.has(notification.method)) return this.ignoreEndedMainNotification(notification.method);
    return this.mapActiveMainNotification(notification);
  }

  private mapMainLifecycleNotification(notification: CodexNotification): CodexMappedEvent[] | undefined {
    const handlers: Record<string, () => CodexMappedEvent[] | Promise<CodexMappedEvent[]>> = {
      "thread/goal/updated": () => this.mapGoalUpdated(notification),
      "thread/goal/cleared": () => this.mapGoalCleared(notification),
      "mcpServer/startupStatus/updated": () => this.mapMcpStartupStatus(notification),
      "turn/started": () => {
        const turnId = (notification.params as { turn?: { id?: unknown } }).turn?.id;
        this.activeMainTurnId = typeof turnId === "string" ? turnId : undefined;
        this.turnEnded = false;
        logger.debug("Codex lifecycle notification", { method: notification.method });
        return [];
      },
    };
    return dispatchNativeHandler<CodexMappedEvent[]>(handlers, notification.method);
  }

  private mapGoalUpdated(notification: CodexNotification): CodexMappedEvent[] {
    const params = notification.params as { goal: ThreadGoal; turnId?: string | null };
    const goal = this.mapThreadGoal(params.goal, params.turnId ?? null);
    const events: CodexMappedEvent[] = [{ type: AgentEventType.GoalUpdated, threadId: this.threadId, goal }];
    if (goal.status !== "complete") return events;
    events.push({ type: AgentEventType.Message, threadId: this.threadId, content: `Goal achieved in ${goal.timeUsedSeconds}s.`, tokens: null });
    events.push({ type: AgentEventType.GoalCleared, threadId: this.threadId, providerId: "codex", reason: "completed", turnId: goal.turnId ?? null });
    return events;
  }

  private mapGoalCleared(notification: CodexNotification): CodexMappedEvent[] {
    const params = notification.params as { turnId?: string | null };
    return [{ type: AgentEventType.GoalCleared, threadId: this.threadId, providerId: "codex", reason: "cleared", turnId: params.turnId ?? null }];
  }

  private mapMcpStartupStatus(notification: CodexNotification): CodexMappedEvent[] {
    const params = notification.params as { threadId?: string; name: string; status: McpServerStartupStatus | "error"; error?: unknown; failureReason?: unknown };
    const serverThreadId = params.threadId ?? this.mainCodexThreadId;
    if (!serverThreadId) { logger.warn("CodexEventMapper: dropping MCP startup status without thread id", { name: params.name, status: params.status }); return []; }
    const status = params.status === "error" ? "failed" : params.status;
    const event: Extract<CodexMappedEvent, { type: typeof AgentEventType.McpServerStartupStatus }> = { type: AgentEventType.McpServerStartupStatus, threadId: this.threadId, providerId: "codex", serverThreadId, name: params.name, status };
    if (typeof params.error === "string") event.error = params.error;
    if (typeof params.failureReason === "string") event.failureReason = params.failureReason;
    return [event];
  }

  private ignoreEndedMainNotification(method: string): CodexMappedEvent[] {
    this.disposition = { kind: "ignored-with-reason", reason: "turn-already-completed" };
    logger.debug("Codex notification ignored after turn/completed", { method });
    return [];
  }

  private mapActiveMainNotification(notification: CodexNotification): CodexMappedEvent[] | Promise<CodexMappedEvent[]> {
    if (notification.method === "account/rateLimits/updated") return this.recordAccountRateLimits(notification.params);
    if (notification.method === "thread/started" || notification.method === "account/updated") return [];
    const handlers: Record<string, () => CodexMappedEvent[] | Promise<CodexMappedEvent[]>> = {
      "item/started": () => this.mapMainItemStarted(notification),
      "item/reasoning/textDelta": () => this.mapReasoningDelta(notification),
      "item/reasoning/summaryTextDelta": () => this.mapReasoningDelta(notification),
      "item/plan/delta": () => [],
      "turn/plan/updated": () => this.mapPlanUpdated(notification),
      "item/agentMessage/delta": () => this.mapAssistantDelta(notification),
      "item/commandExecution/outputDelta": () => this.mapCommandOutputDelta(notification),
      "item/completed": () => this.mapMainItemCompleted(notification),
      "turn/completed": () => this.mapMainTurnCompleted(notification),
      "thread/tokenUsage/updated": () => this.recordMainTokenUsage(notification),
      error: () => this.mapMainError(notification),
    };
    const events = dispatchNativeHandler<CodexMappedEvent[] | Promise<CodexMappedEvent[]>>(handlers, notification.method);
    if (events !== undefined) return events;
    const ignoredReason = codexIgnoredNotificationReason(notification.method);
    if (ignoredReason) {
      this.disposition = { kind: "ignored-with-reason", reason: ignoredReason };
      return [];
    }
    return this.unknownNotification(notification.method);
  }

  private unknownNotification(nativeMethod: string): CodexMappedEvent[] {
    const method = this.boundedText(nativeMethod, "unknown").slice(0, 128);
    this.disposition = { kind: "diagnostic", reason: "unknown-notification" };
    logger.warn("CodexEventMapper: unrecognized notification", { method });
    return [];
  }

  private async mapMainItemStarted(notification: CodexNotification): Promise<CodexMappedEvent[]> {
    const item = (notification.params as { item?: CompletedItem }).item;
    if (item?.type === "agentMessage" || item?.type === "message") return this.mapAssistantItemStarted(notification, item);
    const itemId = typeof item?.id === "string" ? item.id : undefined;
    if (item?.type === "collabAgentToolCall" && this.isWaitCollab(item)) return [];
    return await this.mapStartedMainItem(item, itemId, notification, this.drainAssistantBoundaryBeforeItem(itemId));
  }

  private mapAssistantItemStarted(notification: CodexNotification, item: CompletedItem): CodexMappedEvent[] {
    const itemId = this.assistantItemId(notification, item);
    const boundaries = this.drainAssistantBoundaryBeforeItem(itemId);
    if (this.assistantItems.get(itemId)?.status !== "completed") {
      this.assistantItem(itemId, item.phase);
      this.currentAssistantItemId = itemId;
    }
    return boundaries;
  }

  private async mapStartedMainItem(item: CompletedItem | undefined, itemId: string | undefined, notification: CodexNotification, boundaryEvents: CodexMappedEvent[]): Promise<CodexMappedEvent[]> {
    if (item?.type === "subAgentActivity" && itemId) return [...boundaryEvents, ...await this.mapSubAgentActivityStart(item, itemId, true, notification)];
    this.clearLegacyCollabScope(item?.type);
    if (item?.type === "collabAgentToolCall" && itemId) return await this.mapMainCollabStarted(item, itemId, notification, boundaryEvents);
    return this.mapMainToolStarted(item, itemId, notification, boundaryEvents);
  }

  private clearLegacyCollabScope(itemType: string | undefined): void {
    if (!itemType || !TOOL_LIKE_ITEM_TYPES.has(itemType) || itemType === "collabAgentToolCall" || this.pendingLegacyCollabPops.size === 0) return;
    for (const legacyId of this.pendingLegacyCollabPops) this.popCollabFromScopeStack(legacyId);
    this.pendingLegacyCollabPops.clear();
  }

  private async mapMainCollabStarted(item: CompletedItem, itemId: string, notification: CodexNotification, boundaryEvents: CodexMappedEvent[]): Promise<CodexMappedEvent[]> {
    const isSpawn = this.isSpawnAgentCollab(item);
    this.rememberPendingChildPrompt(item);
    const receiverCount = isSpawn ? await this.registerCollabReceiverThreads(itemId, item, true) : 0;
    if (this.collabToolUseFromStartIds.has(itemId)) return this.refreshStartedSpawn(item, itemId, isSpawn, receiverCount, boundaryEvents);
    const alreadyEmitted = this.emittedAgentToolUseIds.has(itemId);
    const toolUse = this.buildCollabToolUseEvent(item, itemId, notification);
    if (this.shouldTrackCollabScope(item, isSpawn, receiverCount)) this.collabScopeStack.push(itemId);
    this.collabToolUseFromStartIds.add(itemId);
    this.emittedAgentToolUseIds.add(itemId);
    if (isSpawn && receiverCount > 0) this.openSpawnAgentIds.add(itemId);
    return alreadyEmitted ? boundaryEvents : [...boundaryEvents, toolUse];
  }

  private refreshStartedSpawn(item: CompletedItem, itemId: string, isSpawn: boolean, receiverCount: number, boundaryEvents: CodexMappedEvent[]): CodexMappedEvent[] {
    if (!isSpawn) return boundaryEvents;
    this.mergeSpawnAgentToolInput(itemId, item);
    if (receiverCount > 0) this.openSpawnAgentIds.add(itemId);
    return boundaryEvents;
  }

  private mapMainToolStarted(item: CompletedItem | undefined, itemId: string | undefined, notification: CodexNotification, boundaryEvents: CodexMappedEvent[]): CodexMappedEvent[] {
    const lifecycleStart = this.startLifecycleItem(item?.type, itemId);
    if (lifecycleStart) return [...boundaryEvents, ...lifecycleStart];
    if (!item || !itemId || !TOOL_LIKE_ITEM_TYPES.has(item.type) || item.type === "webSearch") return this.logMainItemStarted(notification.method, item?.type, boundaryEvents);
    const toolUse = this.startedToolUse(item, itemId, notification);
    if (!toolUse) return this.logMainItemStarted(notification.method, item.type, boundaryEvents);
    const taskId = this.rememberRunningCommand(itemId, notification);
    if (taskId) toolUse.backgroundTaskId = taskId;
    return [...boundaryEvents, toolUse];
  }

  private startedToolUse(item: CompletedItem, itemId: string, notification: CodexNotification, child?: ChildNotificationContext): ToolUseAgentEvent | undefined {
    const toolUse = this.buildToolUseEvent(item, itemId, notification);
    if (!toolUse) return undefined;
    if (item.type === "commandExecution") {
      const key = this.commandKey(itemId, this.notificationThreadId(notification));
      const existing = this.commandCalls.get(key);
      if (existing === "denied" || existing?.use.phase === "waiting") return undefined;
      this.commandCalls.set(key, { use: toolUse, child });
    }
    this.startedToolUseSignatures.set(itemId, this.toolUseSignature(toolUse));
    return toolUse;
  }

  private commandKey(toolCallId: string, nativeThreadId: string | undefined): string {
    return JSON.stringify([nativeThreadId, toolCallId]);
  }

  /** Marks a known native command as waiting for its approval. */
  commandApprovalRequested(toolCallId: string, nativeThreadId: string): ProviderRuntimeEvent[] {
    const call = this.commandCalls.get(this.commandKey(toolCallId, nativeThreadId));
    // Network approvals carry their own ID and are intentionally left unbound.
    if (!call || call === "denied" || call.use.phase === "waiting") return [];
    call.use = { ...call.use, status: "running", phase: "waiting" };
    return this.commandApprovalEvents(call.use, call.child, "approval-requested");
  }

  /** Starts command timing after approval or settles a denied command. */
  async commandApprovalResolved(toolCallId: string, allowed: boolean, nativeThreadId: string): Promise<ProviderRuntimeEvent[]> {
    const key = this.commandKey(toolCallId, nativeThreadId);
    const call = this.commandCalls.get(key);
    if (!call || call === "denied" || call.use.phase !== "waiting") return [];
    if (allowed) {
      const { phase: _phase, ...running } = call.use;
      call.use = running;
      return this.commandApprovalEvents(running, call.child, "approval-allowed");
    }
    this.commandCalls.set(key, "denied");
    this.runningCommands.delete(toolCallId);
    this.commandOutputBuffers.delete(toolCallId);
    const result = await this.toolResultEvent({ toolCallId, output: "Command denied before execution.", isError: false, denied: true });
    return this.commandApprovalEvents(result, call.child, "approval-denied");
  }

  private commandApprovalEvents(event: ToolUseAgentEvent | ToolResultAgentEvent, child: ChildNotificationContext | undefined, eventKey: string): ProviderRuntimeEvent[] {
    const events = child ? this.withChildNotificationEvidence([event], child, event.toolCallId, eventKey) : [event];
    return events.map((mapped) => this.toRuntimeEvent(mapped));
  }

  private rememberRunningCommand(itemId: string, notification: CodexNotification): string | undefined {
    if (!this.supportsBackgroundCommands || notification.unrecognized || notification.method !== "item/started") return undefined;
    const { item, turnId } = notification.params;
    if (item.type !== "commandExecution" || item.status !== "inProgress" || !item.processId || !turnId) return undefined;
    this.runningCommands.set(itemId, { nativeTurnId: turnId, taskId: item.processId, label: item.command?.trim().slice(0, 500) || "Command" });
    return item.processId;
  }

  private startLifecycleItem(itemType: string | undefined, itemId: string | undefined): CodexMappedEvent[] | undefined {
    if (!itemId) return undefined;
    if (itemType === "contextCompaction") return this.startCompaction(itemId);
    if (itemType === "reasoning") return this.startReasoning(itemId);
    return undefined;
  }

  private startCompaction(itemId: string): CodexMappedEvent[] {
    const alreadyOpen = this.openCompactionItemIds.size > 0;
    this.openCompactionItemIds.add(itemId);
    return alreadyOpen ? [] : [{ type: AgentEventType.Compacting, threadId: this.threadId, active: true }];
  }

  private finishCompaction(item: CompletedItem): CodexMappedEvent[] {
    if (typeof item.id !== "string" || !this.openCompactionItemIds.has(item.id)) return this.consumeCompletedItem(item.type);
    this.openCompactionItemIds.delete(item.id);
    return this.openCompactionItemIds.size > 0 ? [] : [{ type: AgentEventType.Compacting, threadId: this.threadId, active: false }];
  }

  private closeOpenCompactions(): CodexMappedEvent[] {
    if (this.openCompactionItemIds.size === 0) return [];
    this.openCompactionItemIds.clear();
    return [{ type: AgentEventType.Compacting, threadId: this.threadId, active: false }];
  }

  private logMainItemStarted(method: string, itemType: string | undefined, boundaryEvents: CodexMappedEvent[]): CodexMappedEvent[] {
    if (itemType && !TOOL_LIKE_ITEM_TYPES.has(itemType) && !SILENT_ITEM_TYPES.has(itemType) && !["userMessage", "agentMessage", "message", "reasoning", "subAgentActivity"].includes(itemType)) {
      return [...boundaryEvents, ...this.unknownNotification(`${method}/${itemType}`)];
    }
    this.disposition = { kind: "ignored-with-reason", reason: "item-start-has-no-transcript-projection" };
    logger.debug("Codex lifecycle notification", { method, itemType });
    return boundaryEvents;
  }

  private mapReasoningDelta(notification: CodexNotification): CodexMappedEvent[] {
    const params = notification.params as { delta?: unknown; text?: unknown; itemId?: unknown; summaryIndex?: unknown; contentIndex?: unknown };
    const text = typeof params.delta === "string" ? params.delta : typeof params.text === "string" ? params.text : "";
    if (!text) return [];
    const itemId = typeof params.itemId === "string" && params.itemId ? params.itemId : undefined;
    const key = itemId ?? "";
    const streamed = this.streamedReasoningByItem.get(key) ?? "";
    const delta = (this.startsNewReasoningPart(key, params) && streamed ? REASONING_PART_SEPARATOR : "") + text;
    this.streamedReasoningByItem.set(key, streamed + delta);
    return [...this.drainPendingAssistantBoundary(false), this.reasoningDelta(delta, itemId)];
  }

  private startsNewReasoningPart(key: string, params: { summaryIndex?: unknown; contentIndex?: unknown }): boolean {
    const part = typeof params.summaryIndex === "number" ? `summary:${params.summaryIndex}` : typeof params.contentIndex === "number" ? `content:${params.contentIndex}` : undefined;
    if (part === undefined) return false;
    const previous = this.reasoningPartByItem.get(key);
    this.reasoningPartByItem.set(key, part);
    return previous !== undefined && previous !== part;
  }

  /**
   * Opens the block when the model starts reasoning. Codex sends summary text in one burst
   * seconds later, so a block opened at the first text would always read as zero duration.
   */
  private startReasoning(itemId: string): CodexMappedEvent[] {
    if (this.streamedReasoningByItem.has(itemId)) return [];
    this.streamedReasoningByItem.set(itemId, "");
    return [this.reasoningDelta("", itemId)];
  }

  private reasoningDelta(delta: string, reasoningItemId: string | undefined, done?: true): CodexMappedEvent {
    return {
      type: AgentEventType.ReasoningDelta,
      threadId: this.threadId,
      delta,
      ...(reasoningItemId ? { reasoningItemId } : {}),
      ...(done ? { done } : {}),
    };
  }

  private mapPlanUpdated(notification: CodexNotification): CodexMappedEvent[] {
    const params = notification.params as { turnId?: string; explanation?: unknown; plan?: unknown };
    if (!Array.isArray(params.plan) || params.plan.length === 0) return [];
    const toolCallId = `codex-plan-${params.turnId ?? "unknown"}-${++this.planUpdateSeq}`;
    const toolInput: Record<string, unknown> = { plan: params.plan };
    if (typeof params.explanation === "string" && params.explanation.length > 0) toolInput.explanation = params.explanation;
    return [...this.drainPendingAssistantBoundary(false), { type: AgentEventType.ToolUse, threadId: this.threadId, toolCallId, toolName: "update_plan", toolInput }, { type: AgentEventType.ToolResult, threadId: this.threadId, toolCallId, output: "Plan updated", isError: false }];
  }

  private mapAssistantDelta(notification: CodexNotification): CodexMappedEvent[] {
    const delta = (notification.params as { delta?: string }).delta;
    if (!delta) return [];
    const itemId = this.assistantItemId(notification);
    if (this.assistantItems.get(itemId)?.status !== undefined && this.assistantItems.get(itemId)?.status !== "open") return [];
    const boundaryEvents = this.drainAssistantBoundaryBeforeItem(itemId);
    const item = this.assistantItem(itemId);
    item.text += delta;
    this.currentAssistantItemId = itemId;
    return [...boundaryEvents, { type: AgentEventType.TextDelta, threadId: this.threadId,
      textItemId: this.assistantTextItemId(itemId), delta, isFinalResponse: item.phase === "final_answer" }];
  }

  private async mapCommandOutputDelta(notification: CodexNotification): Promise<CodexMappedEvent[]> {
    const { itemId, delta } = notification.params as { itemId?: string; delta?: string };
    if (itemId && this.commandCalls.get(this.commandKey(itemId, this.notificationThreadId(notification))) === "denied") return [];
    if (itemId && delta) await this.commandOutputBuffer(itemId).append(delta);
    return this.drainPendingAssistantBoundary(false);
  }

  private async mapMainItemCompleted(notification: CodexNotification): Promise<CodexMappedEvent[]> {
    const item = (notification.params as { item?: CompletedItem }).item;
    const itemId = typeof item?.id === "string" ? item.id : undefined;
    if (itemId && item?.type === "commandExecution") this.runningCommands.delete(itemId);
    const boundaryEvents = this.shouldDrainAssistantBeforeCompletion(item, itemId) ? this.drainAssistantBoundaryBeforeItem(itemId) : [];
    logger.debug("Codex item/completed", { type: item?.type });
    return [...boundaryEvents, ...(item ? await this.mapItemCompleted(item, notification) : this.malformedNotification())];
  }

  private shouldDrainAssistantBeforeCompletion(item: CompletedItem | undefined, itemId: string | undefined): boolean {
    if (!item) return true;
    if (item.type === "agentMessage" || item.type === "message") return false;
    if (item.type !== "collabAgentToolCall") return true;
    if (this.isWaitCollab(item)) return false;
    return !this.isSpawnAgentCollab(item) || !itemId || !this.collabToolUseFromStartIds.has(itemId);
  }

  private async mapMainTurnCompleted(notification: CodexNotification): Promise<CodexMappedEvent[]> {
    const turn = (notification.params as { turn?: { status?: string; error?: { message?: string; codexErrorInfo?: unknown }; usage?: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number } } }).turn;
    logger.debug("Codex turn/completed", { status: turn?.status });
    const prelude = [...this.closeOpenCompactions(), ...this.backgroundRunningCommands(this.nativeTurnId(notification))];
    if (turn?.status === "failed") return [...prelude, ...await this.mapFailedMainTurn(turn)];
    if (turn?.status === "interrupted") return [...prelude, ...await this.finishInterruptedMainTurn()];
    return [...prelude, ...await this.finishCompletedMainTurn(turn?.usage)];
  }

  private backgroundRunningCommands(nativeTurnId: string | undefined): CodexMappedEvent[] {
    const events: CodexMappedEvent[] = [];
    for (const [toolCallId, command] of this.runningCommands) {
      if (command.nativeTurnId !== nativeTurnId) continue;
      events.push({ type: AgentEventType.ToolBackgrounded, threadId: this.threadId, toolCallId,
        kind: "command", taskId: command.taskId, label: command.label });
    }
    return events;
  }

  private recordAccountRateLimits(params: unknown): CodexMappedEvent[] {
    const update = readCodexRateLimits(params);
    // Updates are sparse: a window the update leaves out keeps its last known value.
    if (update?.primary) this.accountRateLimits.primary = update.primary;
    if (update?.secondary) this.accountRateLimits.secondary = update.secondary;
    return [];
  }

  private async mapFailedMainTurn(turn: { error?: { message?: string; codexErrorInfo?: unknown } }): Promise<CodexMappedEvent[]> {
    const error = turn.error?.message ?? "Codex turn failed";
    logger.error("Codex turn failed", { error, codexErrorInfo: turn.error?.codexErrorInfo });
    const failure = classifyCodexFailure({
      codexErrorInfo: turn.error?.codexErrorInfo,
      rateLimits: this.accountRateLimits,
      retriesMade: this.turnRetriesMade,
    }, Date.now());
    const errorEvent: CodexMappedEvent = { type: AgentEventType.Error, threadId: this.threadId, error, failure };
    const events = [...this.drainPendingAssistantBoundary(false), ...await this.finishActiveApprovalReviews("Review failed"), errorEvent];
    this.completeMainTurnState();
    return events;
  }

  private async finishInterruptedMainTurn(): Promise<CodexMappedEvent[]> {
    const events = [...this.drainPendingAssistantBoundary(false), ...await this.finishActiveApprovalReviews("Review aborted")];
    this.completeMainTurnState();
    return events;
  }

  private recordMainTokenUsage(notification: CodexNotification): CodexMappedEvent[] {
    if (notification.unrecognized || notification.method !== "thread/tokenUsage/updated") return [];
    if (this.turnEnded || notification.params.turnId !== this.activeMainTurnId) return [];
    const usage = notification.params.tokenUsage;
    // The first update can include earlier turns from a resumed native thread.
    this.turnTokenBaseline ??= {
      totalTokens: usage.total.totalTokens - usage.last.totalTokens,
      cachedInputTokens: usage.total.cachedInputTokens - usage.last.cachedInputTokens,
      outputTokens: usage.total.outputTokens - usage.last.outputTokens,
    };
    this.turnTokenUsage = usage;
    return [{ type: AgentEventType.ContextEstimate, threadId: this.threadId, ...this.currentTokenUsage() }];
  }

  private currentTokenUsage(usage: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number } = {}) {
    const native = this.turnTokenUsage;
    const baseline = this.turnTokenBaseline;
    if (native && baseline) return {
      tokensIn: native.last.inputTokens,
      tokensOut: native.total.outputTokens - baseline.outputTokens,
      totalProcessedTokens: native.total.totalTokens - baseline.totalTokens,
      cacheReadTokens: native.total.cachedInputTokens - baseline.cachedInputTokens || undefined,
      contextWindow: native.modelContextWindow ?? undefined,
    };
    const tokensIn = usage.input_tokens ?? 0;
    const tokensOut = usage.output_tokens ?? 0;
    return { tokensIn, tokensOut, totalProcessedTokens: tokensIn + tokensOut, cacheReadTokens: usage.cached_input_tokens || undefined, contextWindow: undefined };
  }

  private async finishCompletedMainTurn(usage: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number } | undefined): Promise<CodexMappedEvent[]> {
    const events = [...this.drainPendingAssistantBoundary(true), ...await this.finishActiveApprovalReviews("Review aborted")];
    if (this.finalAssistantText !== undefined) events.push({ type: AgentEventType.Message, threadId: this.threadId, content: this.finalAssistantText, tokens: null });
    events.push({ type: AgentEventType.TurnComplete, threadId: this.threadId, reason: "end_turn", costUsd: null, ...this.currentTokenUsage(usage), providerId: "codex" });
    this.completeMainTurnState();
    return events;
  }

  private completeMainTurnState(): void {
    this.reset();
    // A later notification from this completed native turn cannot belong to a new dispatch.
    this.activeMainTurnId = undefined;
    this.turnEnded = true;
  }

  private async finishActiveApprovalReviews(output: "Review aborted" | "Review failed"): Promise<CodexMappedEvent[]> {
    const events: CodexMappedEvent[] = [];
    for (const reviewId of this.startedApprovalReviewIds) {
      this.completedApprovalReviewIds.add(reviewId);
      events.push(await this.toolResultEvent({
        toolCallId: `approval-review:${reviewId}`,
        output,
        isError: true,
        toolInput: { reviewId, status: "aborted" },
      }));
    }
    this.startedApprovalReviewIds.clear();
    return events;
  }

  private mapMainError(notification: CodexNotification): CodexMappedEvent[] {
    const params = notification.params as { error?: { message?: string; codexErrorInfo?: unknown }; willRetry?: boolean };
    const error = params.error?.message ?? "Unknown error from codex app-server";
    logger.debug("Codex error notification", { error, willRetry: params.willRetry ?? false });
    const event = params.willRetry
      ? this.apiRetryEvent(error, params.error?.codexErrorInfo)
      : { type: AgentEventType.System, threadId: this.threadId, subtype: "provider.notice.codex-error", message: error };
    return [...this.drainPendingAssistantBoundary(false), event];
  }

  private apiRetryEvent(reason: string, codexErrorInfo: unknown): CodexMappedEvent {
    this.turnRetriesMade += 1;
    const errorStatus = readCodexErrorInfo(codexErrorInfo).status;
    return {
      type: AgentEventType.ApiRetry,
      threadId: this.threadId,
      reason,
      attempt: this.turnRetriesMade,
      ...(errorStatus === undefined ? {} : { errorStatus }),
    };
  }

  /** Resets per-turn accumulated state between turns. */
  reset(): void {
    this.capturedPlanItemIds.clear();
    this.turnTokenUsage = undefined;
    this.turnRetriesMade = 0;
    this.turnTokenBaseline = undefined;
    this.assistantItems.clear();
    this.assistantItemAliases.clear();
    this.currentAssistantItemId = undefined;
    this.legacyAssistantCandidateId = undefined;
    this.finalAssistantText = undefined;
    this.assistantFallbackSequence = 0;
    this.assistantIdentityScope = NodeCrypto.randomUUID();
    this.streamedReasoningByItem.clear();
    this.reasoningPartByItem.clear();
    this.planUpdateSeq = 0;
    this.commandOutputBuffers.clear();
    this.runningCommands.clear();
    this.commandCalls.clear();
    this.startedToolUseSignatures.clear();
    this.collabScopeStack = [];
    this.collabToolUseFromStartIds.clear();
    this.emittedAgentToolUseIds.clear();
    this.openSpawnAgentIds.clear();
    this.completedSpawnAgentIds.clear();
    this.completedSpawnAgentResults.clear();
    this.spawnAgentToolInputById.clear();
    this.childThreadMetadataById.clear();
    this.parentAgentToolCallIdById.clear();
    this.childSpawnEvidenceByCollabId.clear();
    this.childAssistantTextByThreadId.clear();
    this.childAssistantItemIdByThreadId.clear();
    this.childAssistantTextEventCountByItemId.clear();
    this.pendingChildPromptByThreadId.clear();
    this.emittedChildTurnStarts.clear();
    this.pendingLegacyCollabPops.clear();
    this.earlyChildNotificationsByThread.clear();
    this.earlyChildNotificationCount = 0;
    this.childNotificationsBeforeTurnByThread.clear();
    this.childNotificationsBeforeTurnCount = 0;
    this.replayedChildEvents = [];
    this.openCompactionItemIds.clear();
    // Note: turnEnded is intentionally NOT cleared here. reset() is called
    // from inside turn/completed, and we want the latch to stay armed until
    // the next turn opens. Use prepareForTurn() before a new outbound turn.
  }

  /**
   * Clears per-turn buffers and re-opens event emission for the next turn.
   * Call from CodexProvider before runTurn on a reused session so streaming
   * tokens are not suppressed while waiting for turn/started.
   */
  prepareForTurn(owner?: { executionId: string; deliveryAttempt: number }): void {
    this.reset();
    if (owner) this.assistantIdentityScope = JSON.stringify(owner);
    this.turnEnded = false;
  }

  /**
   * Maps a completed `ThreadItem` to zero or more `AgentEvent` objects.
   */
  private async mapItemCompleted(
    item: CompletedItem | undefined,
    notification: CodexNotification,
    route: "main" | "child" = "main",
  ): Promise<CodexMappedEvent[]> {
    if (!item) return [];
    const handlers: Partial<Record<CompletedItem["type"], () => CodexMappedEvent[] | Promise<CodexMappedEvent[]>>> = {
      userMessage: () => [],
      agentMessage: () => this.recordAssistantCompletion(item, notification),
      plan: () => route === "main" ? this.captureCompletedPlan(item) : [],
      message: () => this.recordAssistantCompletion(item, notification),
      reasoning: () => this.mapCompletedReasoning(item),
      subAgentActivity: () => this.mapCompletedSubAgentActivity(item, notification),
      function_call: () => this.mapCompletedFunctionCall(item, notification),
      commandExecution: () => this.mapCompletedCommand(item, notification),
      fileChange: () => this.mapCompletedFileChange(item, notification),
      collabAgentToolCall: () => this.mapCompletedCollab(item, notification, route),
      mcpToolCall: () => this.mapCompletedMcpTool(item, notification),
      dynamicToolCall: () => this.mapCompletedMcpTool(item, notification),
      contextCompaction: () => this.finishCompaction(item),
    };
    const events = await dispatchNativeHandler<CodexMappedEvent[] | Promise<CodexMappedEvent[]>>(handlers, item.type);
    if (events !== undefined) return events;
    return this.consumeCompletedItem(item.type);
  }

  private captureCompletedPlan(item: CompletedItem): CodexMappedEvent[] {
    if (!item.id || typeof item.text !== "string" || !item.text.trim()) return [];
    if (this.capturedPlanItemIds.has(item.id)) return [];
    this.capturedPlanItemIds.add(item.id);
    return [{
      type: AgentEventType.Message,
      threadId: this.threadId,
      content: "",
      tokens: null,
      planCapture: { markdown: item.text, source: "native" },
    }];
  }

  /**
   * Closes one reasoning item with the suffix its deltas did not stream. Summary and full-text
   * deltas share one positional buffer, matching how `completedReasoningText` joins them.
   * An item with no text that never streamed (encrypted reasoning) has no row to close.
   */
  private mapCompletedReasoning(item: CompletedItem): CodexMappedEvent[] {
    const full = this.completedReasoningText(item);
    const key = item.id ?? "";
    const streamed = this.streamedReasoningByItem.get(key);
    if (streamed === undefined && !full) return [];
    const prefix = streamed ?? "";
    this.streamedReasoningByItem.set(key, full.length > prefix.length ? full : prefix);
    const delta = full.length > prefix.length ? full.slice(prefix.length) : "";
    return [this.reasoningDelta(delta, item.id, true)];
  }

  private completedReasoningText(item: CompletedItem): string {
    const summary = Array.isArray(item.summary) ? item.summary : [];
    const reasoningContent = Array.isArray(item.reasoningContent) ? item.reasoningContent : [];
    const rawContent = (item as { content?: unknown }).content;
    const content = reasoningContent.length > 0 ? reasoningContent : this.stringContentArray(rawContent);
    return [...summary, ...content].join(REASONING_PART_SEPARATOR);
  }

  private stringContentArray(value: unknown): string[] {
    return Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value as string[] : [];
  }

  private async mapCompletedSubAgentActivity(item: CompletedItem, notification: CodexNotification): Promise<CodexMappedEvent[]> {
    return item.id ? await this.mapSubAgentActivityStart(item, item.id, false, notification) : [];
  }

  private async mapCompletedFunctionCall(item: CompletedItem, notification: CodexNotification): Promise<CodexMappedEvent[]> {
    const toolCallId = item.id ?? `fc-${NodeCrypto.randomUUID()}`;
    return await this.completedToolEvents(item, toolCallId, notification, { isError: false, output: typeof item.output === "string" ? item.output : "" });
  }

  private async mapCompletedCommand(item: CompletedItem, notification: CodexNotification): Promise<CodexMappedEvent[]> {
    const toolCallId = item.id ?? `cmd-${NodeCrypto.randomUUID()}`;
    const bufferedOutput = this.takeCommandOutputBuffer(item, toolCallId);
    const fallback = this.commandCompletionOutput(item);
    const key = this.commandKey(toolCallId, this.notificationThreadId(notification));
    if (this.commandCalls.get(key) === "denied") return [];
    if (item.status === "declined") {
      this.commandCalls.set(key, "denied");
      return await this.completedToolEvents(item, toolCallId, notification, { isError: false, denied: true, output: bufferedOutput, fallback });
    }
    this.commandCalls.delete(key);
    const exitCode = typeof item.exitCode === "number" && Number.isInteger(item.exitCode) ? item.exitCode : undefined;
    return await this.completedToolEvents(item, toolCallId, notification, { isError: item.status === "failed" || (exitCode !== undefined && exitCode !== 0), ...(exitCode !== undefined ? { exitCode } : {}), output: bufferedOutput, fallback });
  }

  private takeCommandOutputBuffer(item: CompletedItem, toolCallId: string): BoundedToolOutputBuffer | undefined {
    const bufferedOutput = this.commandOutputBuffers.get(toolCallId) ?? this.takeMostRecentCommandBuffer(item);
    this.commandOutputBuffers.delete(toolCallId);
    return bufferedOutput;
  }

  private takeMostRecentCommandBuffer(item: CompletedItem): BoundedToolOutputBuffer | undefined {
    if (item.id || this.commandOutputBuffers.size === 0) return undefined;
    const lastKey = [...this.commandOutputBuffers.keys()].pop();
    if (!lastKey) return undefined;
    const buffer = this.commandOutputBuffers.get(lastKey);
    this.commandOutputBuffers.delete(lastKey);
    return buffer;
  }

  private commandCompletionOutput(item: CompletedItem): string {
    if (typeof item.aggregatedOutput === "string" && item.aggregatedOutput.length > 0) return item.aggregatedOutput;
    return typeof item.output === "string" ? item.output : "";
  }

  private async mapCompletedFileChange(item: CompletedItem, notification: CodexNotification): Promise<CodexMappedEvent[]> {
    const toolCallId = item.id ?? `fchg-${NodeCrypto.randomUUID()}`;
    return await this.completedToolEvents(item, toolCallId, notification, { isError: false, output: (item.changes ?? []).map((change) => change.path).join(", ") });
  }

  private async mapCompletedMcpTool(item: CompletedItem, notification: CodexNotification): Promise<CodexMappedEvent[]> {
    const toolCallId = item.id ?? `mcp-${NodeCrypto.randomUUID()}`;
    return await this.completedToolEvents(item, toolCallId, notification, {
      isError: item.status === "failed" || item.error != null,
      output: this.completedMcpToolOutput(item),
    });
  }

  private completedMcpToolOutput(item: CompletedItem): string {
    if (typeof item.error === "string") return item.error;
    if (item.error != null) return item.error.message;
    if (typeof item.result === "string") return item.result;
    if (item.result == null) return "";

    const textBlocks = item.result.content.flatMap(mcpTextBlock);
    if (textBlocks.length > 0) return textBlocks.join("\n");
    if (item.result.structuredContent !== undefined) return JSON.stringify(item.result.structuredContent);
    return "";
  }

  private async completedToolEvents(
    item: CompletedItem,
    toolCallId: string,
    notification: CodexNotification,
    result: { isError: boolean; denied?: true; output: string | BoundedToolOutputBuffer | undefined; fallback?: string; exitCode?: number },
  ): Promise<CodexMappedEvent[]> {
    const toolUse = this.buildToolUseEvent(item, toolCallId, notification);
    const toolResult = await this.toolResultEvent({ toolCallId, ...result });
    return this.shouldEmitCompletionToolUse(toolCallId, toolUse) ? [toolUse, toolResult] : [toolResult];
  }

  private async mapCompletedCollab(item: CompletedItem, notification: CodexNotification, route: "main" | "child"): Promise<CodexMappedEvent[]> {
    const toolCallId = item.id ?? `collab-${NodeCrypto.randomUUID()}`;
    if (this.isWaitCollab(item)) return await this.mapWaitStates(item);
    const isSpawn = this.isSpawnAgentCollab(item);
    if (route === "main") this.rememberPendingChildPrompt(item);
    const toolResult = await this.completedCollabToolResult(item, toolCallId);
    const receiverCount = await this.prepareCompletedCollab(item, toolCallId, notification, route, isSpawn);
    if (this.collabToolUseFromStartIds.has(toolCallId)) return this.completeStartedCollab(item, toolCallId, route, isSpawn, toolResult);
    if (route === "child") return this.completeChildCollab(item, toolCallId, notification, isSpawn, toolResult);
    return this.completeLegacyCollab(item, toolCallId, notification, isSpawn, receiverCount, toolResult);
  }

  private async completedCollabToolResult(item: CompletedItem, toolCallId: string): Promise<ToolResultAgentEvent> {
    const error = typeof item.error === "string" && item.error.length > 0 ? item.error : undefined;
    const output = typeof item.result === "string" && item.result.length > 0 ? item.result : error ?? `Collaboration (${this.collabToolKind(item)})`;
    return await this.toolResultEvent({ toolCallId, isError: Boolean(error), output });
  }

  private async prepareCompletedCollab(item: CompletedItem, toolCallId: string, notification: CodexNotification, route: "main" | "child", isSpawn: boolean): Promise<number> {
    if (!isSpawn) return 0;
    if (route === "child") { this.rememberChildSpawnEvidence(toolCallId, this.childSpawnEvidenceFromNotification(notification, toolCallId, "completed")); this.openSpawnAgentIds.add(toolCallId); }
    const receiverCount = await this.registerCollabReceiverThreads(toolCallId, item);
    this.mergeSpawnAgentToolInput(toolCallId, item);
    if (receiverCount === 0) this.openSpawnAgentIds.delete(toolCallId);
    if (receiverCount > 0 && route !== "child") this.openSpawnAgentIds.add(toolCallId);
    return receiverCount;
  }

  private completeStartedCollab(item: CompletedItem, toolCallId: string, route: "main" | "child", isSpawn: boolean, toolResult: ToolResultAgentEvent): CodexMappedEvent[] {
    this.collabToolUseFromStartIds.delete(toolCallId);
    if (route === "main") this.popCollabFromScopeStack(toolCallId);
    if (!isSpawn) return [toolResult];
    const metadataEvents = this.applySpawnItemMetadata(item);
    if (metadataEvents.length > 0) return metadataEvents;
    const completedResult = this.completedSpawnAgentResults.get(toolCallId);
    const toolInput = this.spawnAgentToolInputById.get(toolCallId);
    return completedResult && toolInput ? [{ ...completedResult, toolInput }] : [];
  }

  private completeChildCollab(item: CompletedItem, toolCallId: string, notification: CodexNotification, isSpawn: boolean, toolResult: ToolResultAgentEvent): CodexMappedEvent[] {
    const toolUse = this.buildCollabToolUseEvent(item, toolCallId, notification);
    return isSpawn ? [toolUse] : [toolUse, toolResult];
  }

  private completeLegacyCollab(item: CompletedItem, toolCallId: string, notification: CodexNotification, isSpawn: boolean, receiverCount: number, toolResult: ToolResultAgentEvent): CodexMappedEvent[] {
    const toolUse = this.buildCollabToolUseEvent(item, toolCallId, notification);
    if (this.shouldTrackCollabScope(item, isSpawn, receiverCount)) { this.collabScopeStack.push(toolCallId); this.pendingLegacyCollabPops.add(toolCallId); }
    const shouldEmitToolUse = !this.emittedAgentToolUseIds.has(toolCallId);
    this.emittedAgentToolUseIds.add(toolCallId);
    if (isSpawn) return shouldEmitToolUse ? [toolUse] : [];
    return shouldEmitToolUse ? [toolUse, toolResult] : [toolResult];
  }

  private consumeCompletedItem(itemType: CompletedItem["type"]): CodexMappedEvent[] {
    if (SILENT_ITEM_TYPES.has(itemType)) {
      this.disposition = { kind: "ignored-with-reason", reason: "item-has-no-transcript-projection" };
      return [];
    }
    return this.unknownNotification(`item/completed/${itemType}`);
  }
}
