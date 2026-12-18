import { withToolMetadata } from "../tool-metadata.js";
import { AgentEventType, type AgentEvent } from "@mcode/contracts/events/agent-event";
import { type ProviderBillingMode } from "@mcode/contracts/providers/usage";
import { type ProviderIdentity } from "@mcode/contracts/compat/agent-model";
import { type TurnFailure } from "@mcode/contracts/models/turn-failure";
import { legacyToolKind } from "@mcode/contracts/compat/tool-kind";
import type { ToolKind } from "@mcode/contracts/models/tool-kind";
import { logger } from "@mcode/shared";
import { parseClaudeFastModeStatus } from "./fast-mode-status.js";
import type { ProviderBackgroundToolSettlement } from "../../host-ports.js";
import type { NativeBackgroundTask } from "../session-runtime.js";
import type { ClaudeContextUsage } from "./context-usage.js";
import { parseClaudeGoalCommandResult } from "./claude-goal-command-parser.js";
import {
  classifyClaudeFailure,
  type ClaudeApiRetryEvidence,
  type ClaudeRateLimitEvidence,
} from "./claude-failure-classifier.js";

type Message = Record<string, unknown>;

/** A timeline row retained until the native task settles. */
export interface HeldBackgroundCall {
  executionId: string;
  kind: "command" | "subagent";
  taskId?: string;
  startedAt: number;
  label: string;
}

/** A level report supersedes fallback launch rows. */
export function effectiveBackgroundTasks(
  liveTasks: ReadonlyMap<string, NativeBackgroundTask> | null,
  rows: ReadonlyMap<string, HeldBackgroundCall>,
): readonly NativeBackgroundTask[] {
  if (liveTasks) return [...liveTasks.values()];
  return [...rows.values()].flatMap((row) => row.taskId
    ? [{ taskId: row.taskId, startedAt: row.startedAt, label: row.label }]
    : []);
}
type Usage = {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  service_tier?: string;
};

/** Exact native parent evidence; absence never declares a root or active child. */
export type ClaudeParentEvidence = { kind: "absent" } | { kind: "root" } | { kind: "native"; id: string };
/** Native source identity travels with the semantic event produced from it. */
export interface ClaudeEventEvidence {
  parent: ClaudeParentEvidence;
  sourceIdentities: readonly ProviderIdentity[];
  nativeEventId?: string;
}
const MAX_TRACKED_TOOLS = 4_096;
const MAX_LAUNCH_LABEL_UTF16_UNITS = 500;
/** Contract bound on one `reasoningDelta` text. */
const MAX_REASONING_DELTA_LENGTH = 65_536;
// Leaves room for the ":thinking:<index>" suffix inside the contract's 256-char item id bound.
const MAX_REASONING_MESSAGE_KEY = 200;
/**
 * Error results the Claude CLI synthesizes when a user interrupt ends a running
 * tool. They report a cancel, not a tool failure.
 */
const CLAUDE_USER_INTERRUPT_RESULTS: ReadonlySet<string> = new Set([
  "[Request interrupted by user for tool use]",
  "[Request interrupted by user]",
]);
// A warning reports usage while requests still succeed, so only a rejection is a block.
const RATE_LIMIT_ACTIVE_BY_STATUS: ReadonlyMap<string, boolean> = new Map([["allowed", false], ["allowed_warning", false], ["rejected", true]]);
// A stopped task was ended on purpose, so it reads as cancelled rather than failed.
const BACKGROUND_TASK_STATUS: ReadonlyMap<string, BackgroundToolStatus> = new Map([
  ["completed", "completed"], ["failed", "failed"], ["stopped", "cancelled"],
]);
const SESSION_ENDED_OUTPUT = "Stopped when the Claude session ended.";
// The CLI frames a subagent's report for the model's benefit. It indents every report
// line, so the first column-zero line after the frame ends the report.
const HANDBACK_FRAME_PREFIX = "[Subagent hand-back] ";
const HANDBACK_REPORT_INDENT = "  ";
const AGENT_RESUME_TRAILER = /^agentId: \S+ \(use SendMessage/;
type BackgroundToolStatus = ProviderBackgroundToolSettlement["status"];
/**
 * The task list names a launch by its description, falling back to the command. A restart note names a stopped
 * command by what it ran and a subagent by its description, so the two labels differ for a described Bash call.
 */
interface LaunchLabels { task: string; call: string }

/** State read by the Claude SDK event mapper. */
export interface ClaudeMappedSession {
  permissionMode?: string;
  model: string;
  pendingToolUses: Set<string>;
  poisoned?: boolean;
}

/** Claude provider callbacks used by the stream event mapper. */
export interface ClaudeEventMapperCallbacks {
  emit(event: AgentEvent, evidence: ClaudeEventEvidence): void;
  getSession(): ClaudeMappedSession | undefined;
  captureSdkSessionId(id: string): boolean;
  observeNativeGoalCommands(
    commands: readonly unknown[],
    version?: unknown,
  ): void;
  applyNativeGoalCommandResult(
    result: NonNullable<ReturnType<typeof parseClaudeGoalCommandResult>>,
  ): void;
  invalidateSdkSession(): void;
  markSessionPoisoned(): void;
  updateUsage(metrics: ClaudeUsageMetrics): ClaudeUsageSnapshot;
  invalidateUsage(): void;
  resolveBillingMode(): Promise<ProviderBillingMode>;
  isSessionStartHookSuppressed(): boolean;
  clearSessionStartHookSuppression(): void;
  /** Execution whose turn is open now; undefined between turns. */
  liveExecutionId(): string | undefined;
  /** Settles a background call whose launching turn has already ended. */
  settleBackgroundTool(settlement: Omit<ProviderBackgroundToolSettlement, "threadId" | "providerId">): Promise<void> | void;
}

/** Usage metrics read from a successful Claude result message. */
export interface ClaudeUsageMetrics {
  costUsd?: number;
  numTurns?: number;
  durationMs?: number;
  serviceTier?: "standard" | "priority" | "batch";
}
/** Usage data included in the provider quota event. */
export interface ClaudeUsageSnapshot {
  sessionCostUsd?: number;
  serviceTier?: "standard" | "priority" | "batch";
  numTurns?: number;
  durationMs?: number;
}
/** Mapping result needed by the stream lifecycle. */
export type ClaudeMapOutcome = "none" | "turn_complete" | "result_error";

/** Converts Claude SDK messages to provider-neutral events. */
export class ClaudeEventMapper {
  private lastFastStatus: string | undefined;
  private readonly launchLabels = new Map<string, LaunchLabels>();
  private liveTasks: ReadonlyMap<string, NativeBackgroundTask> | null = null;
  // Ambient tasks keep their first sighting too, so flipping ambient and back cannot restart the native cap.
  private levelFirstSeenAt = new Map<string, number>();
  private backgroundDirty = false;
  private lastBackgroundTasks = "[]";
  private readonly commandCalls = new Map<string, Extract<AgentEvent, { type: "toolUse" }>>();
  private readonly deniedCommands = new Set<string>();
  private lastAssistantText = "";
  // The CLI yields each finished block before the API reports stop_reason, so main-thread text waits for message_delta, a tool call, or the result.
  private boundaryAwaitsStopReason = false;
  private lastInputTokens: number | undefined;
  private lastContextWindow: { model: string | undefined; tokens: number } | undefined;
  private compacting = false;
  private readonly toolUseIds = new Set<string>();
  /** Tools named at content_block_start whose input is still streaming; the assistant message completes them. */
  private readonly announcedToolIds = new Set<string>();
  private readonly toolParents = new Map<string, ClaudeParentEvidence>();
  /** Agent calls by id, with the run settings already reported for each. */
  private readonly subagentRuns = new Map<string, { parentToolCallId: string | undefined; model?: string; reasoningEffort?: string }>();
  /** Open thinking content-block index to its reasoning item id, for the message currently streaming. */
  private readonly reasoningItemByBlock = new Map<number, string>();
  private reasoningMessageKey: string | undefined;
  private reasoningMessageOrdinal = 0;
  private nativeSource: Message = {};
  private assistantError: string | undefined;
  private apiError: string | undefined;
  private lastApiRetry: ClaudeApiRetryEvidence | undefined;
  // Claude reports rate-limit info only when it changes, so the last report outlives the turn that saw it.
  private lastRateLimit: ClaudeRateLimitEvidence | undefined;
  private readonly handlers: ReadonlyMap<
    string,
    (message: Message) => ClaudeMapOutcome | Promise<ClaudeMapOutcome>
  >;
  private readonly systemHandlers: ReadonlyMap<
    string,
    (message: Message) => void
  >;

  constructor(
    private readonly sessionId: string,
    private readonly threadId: string,
    private readonly callbacks: ClaudeEventMapperCallbacks,
    /** Background calls the SDK process still runs, keyed to the execution that launched them. */
    private readonly backgroundTools: Map<string, HeldBackgroundCall> = new Map(),
  ) {
    this.handlers = new Map<
      string,
      (message: Message) => ClaudeMapOutcome | Promise<ClaudeMapOutcome>
    >([
      ["assistant", this.assistant.bind(this)],
      ["result", this.result.bind(this)],
      ["system", this.system.bind(this)],
      ["tool_use", this.standaloneToolUse.bind(this)],
      ["tool_result", this.toolResult.bind(this)],
      ["user", this.user.bind(this)],
      ["stream_event", this.streamEvent.bind(this)],
      ["tool_progress", this.toolProgress.bind(this)],
      ["rate_limit_event", this.rateLimit.bind(this)],
    ]);
    this.systemHandlers = new Map([
      ["init", this.systemInit.bind(this)],
      ["status", this.systemStatus.bind(this)],
      // Raw diagnostics retain these progress pings; publishing them adds save backlog.
      ["thinking_tokens", () => {}],
      ["compact_boundary", this.compactBoundary.bind(this)],
      ["api_retry", this.apiRetry.bind(this)],
      ["hook_started", this.hookStarted.bind(this)],
      ["hook_progress", this.hookProgress.bind(this)],
      ["hook_response", this.hookResponse.bind(this)],
    ]);
  }

  /** Captures a valid SDK session identity before lifecycle routing. */
  captureSessionIdentity(message: Message, sessionInitialized: boolean): void {
    this.nativeSource = message;
    readParentEvidence(message);
    this.captureSessionId(message, sessionInitialized);
  }

  /** Maps one message after the lifecycle has confirmed whether the session is live. */
  async map(message: Message): Promise<ClaudeMapOutcome> {
    this.nativeSource = message;
    const model = this.callbacks.getSession()?.model;
    const status = model ? parseClaudeFastModeStatus(message, model) : undefined;
    if (status && JSON.stringify(status) !== this.lastFastStatus) {
      this.lastFastStatus = JSON.stringify(status);
      this.callbacks.emit({ type: AgentEventType.FastModeStatus, threadId: this.threadId, status }, {
        parent: { kind: "absent" }, sourceIdentities: [],
      });
    }
    readParentEvidence(message);
    const type = typeof message.type === "string" ? message.type : "";
    const handler = this.handlers.get(type);
    return handler ? await handler(message) : "none";
  }

  /** Publishes a resolved window only while an execution can own the estimate. */
  observeContextUsage(usage: ClaudeContextUsage): void {
    this.lastContextWindow = { model: this.callbacks.getSession()?.model, tokens: usage.windowTokens };
    if (this.callbacks.liveExecutionId()) {
      this.callbacks.emit({
        type: AgentEventType.ContextEstimate,
        threadId: this.threadId,
        tokensIn: usage.usedTokens,
        contextWindow: usage.windowTokens,
      }, { parent: { kind: "absent" }, sourceIdentities: [] });
    }
  }

  /** Resets only derived attribution when a new queued execution consumes its prompt. */
  resetExecution(): void {
    this.lastFastStatus = undefined;
    this.launchLabels.clear();
    this.commandCalls.clear();
    this.deniedCommands.clear();
    this.toolUseIds.clear();
    this.announcedToolIds.clear();
    this.toolParents.clear();
    this.subagentRuns.clear();
    this.reasoningItemByBlock.clear();
    this.reasoningMessageKey = undefined;
    this.lastAssistantText = "";
    this.boundaryAwaitsStopReason = false;
    this.lastInputTokens = undefined;
    this.nativeSource = {};
    this.resetFailureEvidence();
  }

  /** Classifies an exception thrown by the SDK stream with the evidence the turn gathered so far. */
  classifyStreamFailure(error: unknown, now: number): TurnFailure {
    return classifyClaudeFailure({
      assistantError: this.assistantError,
      apiError: this.apiError,
      rateLimit: this.lastRateLimit,
      apiRetry: this.lastApiRetry,
      streamErrorCode: nodeErrorCode(error),
    }, now);
  }

  private resetFailureEvidence(): void {
    this.assistantError = undefined;
    this.apiError = undefined;
    this.lastApiRetry = undefined;
  }

  /**
   * Settles a held background call from its SDK task notification. Runs before
   * turn ownership is checked because the notification usually arrives between turns.
   */
  settleBackgroundTask(message: Message): void {
    if (message.type !== "system" || message.subtype !== "task_notification") return;
    const toolCallId = validIdentity(message.tool_use_id) ?? this.heldCallForTask(validIdentity(message.task_id))?.[0];
    const row = toolCallId && this.backgroundTools.get(toolCallId);
    const status = BACKGROUND_TASK_STATUS.get(stringValue(message.status));
    if (!toolCallId || !row || !status) return;
    this.backgroundTools.delete(toolCallId);
    this.backgroundDirty = true;
    this.settleBackgroundTool(toolCallId, row.executionId, status, stringValue(message.summary));
  }

  /**
   * Child frames cannot open a parent turn, including final frames delivered
   * after the task notification has settled the background call.
   */
  isBackgroundTaskOutput(message: Message): boolean {
    return parentId(message) !== undefined;
  }

  /** Stops every held call because the SDK process that runs them is gone. */
  settleAllBackgroundTools(): { commandIds: string[]; settlements: Promise<void>[] } {
    this.nativeSource = {};
    this.backgroundDirty = true;
    this.liveTasks = new Map();
    this.levelFirstSeenAt.clear();
    this.launchLabels.clear();
    const commandIds: string[] = [];
    const settlements: Promise<void>[] = [];
    for (const [toolCallId, row] of this.backgroundTools) {
      this.backgroundTools.delete(toolCallId);
      if (row.kind === "command") commandIds.push(toolCallId);
      const settlement = this.settleBackgroundTool(toolCallId, row.executionId, "cancelled", SESSION_ENDED_OUTPUT);
      if (settlement) settlements.push(settlement);
    }
    return { commandIds, settlements };
  }

  /** Native occupancy, independent of the turn's timeline rows. */
  backgroundTasks(): readonly NativeBackgroundTask[] {
    return effectiveBackgroundTasks(this.liveTasks, this.backgroundTools);
  }

  /** Replaces membership, excluding ambient watchers. */
  observeBackgroundLevel(message: Message): void {
    if (message.type !== "system" || message.subtype !== "background_tasks_changed" || !Array.isArray(message.tasks)) return;
    const tasks = new Map<string, NativeBackgroundTask>();
    const firstSeenAt = new Map<string, number>();
    for (const value of message.tasks) {
      const task = objectValue(value);
      const taskId = validIdentity(task.task_id);
      if (!taskId) continue;
      const startedAt = this.levelStartedAt(taskId);
      firstSeenAt.set(taskId, startedAt);
      if (task.ambient !== true) {
        tasks.set(taskId, { taskId, startedAt, label: launchLabel(stringValue(task.description) || stringValue(task.task_type)) });
      }
    }
    this.levelFirstSeenAt = firstSeenAt;
    this.liveTasks = tasks;
    this.backgroundDirty = true;
  }

  /** The earlier of the task's first level sighting and its Bash launch. */
  private levelStartedAt(taskId: string): number {
    const firstSeenAt = this.levelFirstSeenAt.get(taskId) ?? Date.now();
    const launchedAt = this.heldCallForTask(taskId)?.[1].startedAt ?? firstSeenAt;
    return Math.min(firstSeenAt, launchedAt);
  }

  private heldCallForTask(taskId: string | undefined): [toolCallId: string, row: HeldBackgroundCall] | undefined {
    if (!taskId) return undefined;
    for (const [toolCallId, row] of this.backgroundTools) {
      if (row.taskId === taskId) return [toolCallId, row];
    }
    return undefined;
  }

  /** Whether this query still owns the launch for the given SDK task. */
  hasHeldBackgroundTask(taskId: string): boolean {
    return this.heldCallForTask(taskId) !== undefined;
  }

  /** Notifies only when native background tasks have changed. */
  flushBackgroundChange(changed: () => void): void {
    if (!this.backgroundDirty) return;
    this.backgroundDirty = false;
    const next = JSON.stringify([...this.backgroundTasks()].sort((a, b) => a.taskId.localeCompare(b.taskId)));
    if (next === this.lastBackgroundTasks) return;
    this.lastBackgroundTasks = next;
    changed();
  }

  private rememberLaunchLabel(toolCallId: string, toolName: string, input: Message): void {
    if (toolName !== "Bash" && toolName !== "Agent") return;
    if (this.launchLabels.size >= MAX_TRACKED_TOOLS) {
      const oldest = this.launchLabels.keys().next().value;
      if (oldest !== undefined) this.launchLabels.delete(oldest);
    }
    const description = stringValue(input.description);
    const command = toolName === "Bash" ? stringValue(input.command) : "";
    this.launchLabels.set(toolCallId, {
      task: launchLabel(description || command || toolName),
      call: launchLabel(toolName === "Bash" ? command : description),
    });
  }

  private settleBackgroundTool(toolCallId: string, executionId: string, status: BackgroundToolStatus, output: string): Promise<void> | void {
    if (executionId !== this.callbacks.liveExecutionId()) {
      return this.callbacks.settleBackgroundTool({ executionId, toolCallId, status, output });
    }
    this.emit({
      type: AgentEventType.ToolResult,
      threadId: this.threadId,
      toolCallId,
      output,
      isError: status === "failed",
      ...(status === "cancelled" && { cancelled: true }),
    });
  }

  private captureSessionId(message: Message, initialized: boolean): void {
    const id = message.session_id;
    if (
      !initialized ||
      typeof id !== "string" ||
      id.trim().length === 0 ||
      !this.callbacks.captureSdkSessionId(id)
    )
      return;
    this.emit({
      type: AgentEventType.System,
      threadId: this.threadId,
      subtype: `sdk_session_id:${id}`,
    });
  }

  private assistant(message: Message): ClaudeMapOutcome {
    const assistant = message.message as
      { content?: Message[]; stop_reason?: string | null } | undefined;
    const content = assistant?.content ?? [];
    const parentToolCallId = parentId(message);
    // A subagent's API error ends only that subagent, not the turn. A later main-thread message
    // without an error means the CLI recovered, so the earlier error no longer explains a failure.
    if (!parentToolCallId) {
      this.assistantError = stringOrUndefined(message.error);
      this.apiError = stringOrUndefined(message.api_error);
    }
    const text = content
      .filter((block) => block.type === "text")
      .map((block) => stringValue(block.text))
      .join("");
    if (text) {
      if (!parentToolCallId) this.lastAssistantText = text;
      this.classifyAssistantText(assistant?.stop_reason ?? null, parentToolCallId);
    }
    this.emitToolUses(content, parentToolCallId);
    if (parentToolCallId) this.reportSubagentRun(parentToolCallId, { model: runModel(objectValue(assistant).model) });
    return "none";
  }

  private classifyAssistantText(stopReason: string | null, parentToolCallId: string | undefined): void {
    if (stopReason === null && !parentToolCallId) this.boundaryAwaitsStopReason = true;
    else this.emitBoundary(finalStopReason(stopReason));
  }

  private emitToolUses(content: Message[], parentToolCallId: string | undefined): void {
    for (const block of content) {
      if (block.type !== "tool_use") continue;
      if (!parentToolCallId) this.emitPendingBoundary(false);
      this.emitToolUse(block, parentToolCallId);
    }
  }

  private emitBoundary(isFinalResponse: boolean): void {
    this.boundaryAwaitsStopReason = false;
    this.emit({ type: AgentEventType.AssistantMessageBoundary, threadId: this.threadId, isFinalResponse });
  }

  private emitPendingBoundary(isFinalResponse: boolean): void {
    if (this.boundaryAwaitsStopReason) this.emitBoundary(isFinalResponse);
  }

  /**
   * Adds the model or effort a subagent actually ran with to its Agent call.
   * The Agent input names a model only when Claude overrides it, so the run itself is the evidence.
   */
  reportSubagentRun(agentToolCallId: string, run: { model?: string; reasoningEffort?: string }): void {
    // A background subagent outlives its launching turn, and an ended turn accepts no further events:
    // the server rejects them and recovery would stop the session, killing the subagent.
    if (this.callbacks.liveExecutionId() === undefined) return;
    const reported = this.subagentRuns.get(agentToolCallId);
    if (!reported) return;
    const toolInput: Record<string, string> = {};
    if (run.model && !reported.model) toolInput.model = reported.model = run.model;
    if (run.reasoningEffort && !reported.reasoningEffort) toolInput.reasoningEffort = reported.reasoningEffort = run.reasoningEffort;
    if (Object.keys(toolInput).length === 0) return;
    // An empty source makes emit attribute the Agent call to its own recorded parent, not to the child message.
    const source = this.nativeSource;
    this.nativeSource = {};
    try {
      this.emit({ type: AgentEventType.ToolUse, threadId: this.threadId, toolCallId: agentToolCallId, toolName: "Agent", toolInput, parentToolCallId: reported.parentToolCallId });
    } finally {
      this.nativeSource = source;
    }
  }

  private emitToolUse(
    block: Message,
    parentToolCallId: string | undefined,
  ): void {
    const toolCallId = stringValue(block.id);
    this.rememberToolParent(toolCallId);
    if (toolCallId && this.toolUseIds.has(toolCallId)) return;
    if (toolCallId) this.registerToolUse(toolCallId);
    const toolName = stringOr(block.name, "unknown");
    this.rememberLaunchLabel(toolCallId, toolName, objectValue(block.input));
    if (toolName === "Agent" && toolCallId) this.trackSubagentRun(toolCallId, parentToolCallId);
    logger.debug("Claude ToolUse from assistant block", {
      toolId: toolCallId,
      toolName,
      parent_tool_use_id: parentToolCallId ?? null,
    });
    this.emitCommandUse({
      type: AgentEventType.ToolUse,
      threadId: this.threadId,
      toolCallId,
      toolName,
      toolInput: canonicalToolInput(toolName, objectValue(block.input)),
      parentToolCallId,
    });
  }

  private emitCommandUse(event: Extract<AgentEvent, { type: "toolUse" }>): void {
    if (event.toolName === "Bash") {
      if (this.callbacks.getSession()?.permissionMode === "supervised") event = { ...event, status: "running", phase: "queued" };
      this.commandCalls.set(event.toolCallId, event);
    }
    this.emit(event);
  }

  /** Binds permission waits to the SDK's exact command invocation. */
  commandApprovalRequested(toolCallId: string): void {
    this.updateCommandStatus(toolCallId, "waiting");
  }

  /** Publishes execution only after permission, and settles a refusal without an SDK error. */
  commandApprovalResolved(toolCallId: string, allowed: boolean): void {
    if (!this.commandCalls.has(toolCallId)) return;
    if (allowed) {
      this.updateCommandStatus(toolCallId, "running");
      return;
    }
    this.deniedCommands.add(toolCallId);
    this.callbacks.getSession()?.pendingToolUses.delete(toolCallId);
    const source = this.nativeSource;
    this.nativeSource = {};
    try {
      this.emit({ type: AgentEventType.ToolResult, threadId: this.threadId, toolCallId,
        output: "Command denied before execution.", isError: false, denied: true });
    } finally {
      this.nativeSource = source;
    }
  }

  private updateCommandStatus(toolCallId: string, status: "waiting" | "running"): void {
    const call = this.commandCalls.get(toolCallId);
    const phase = status === "waiting" ? "waiting" : undefined;
    if (!call || (call.status === "running" && call.phase === phase) || this.deniedCommands.has(toolCallId)) return;
    const updated: Extract<AgentEvent, { type: "toolUse" }> = { ...call, status: "running", phase };
    this.commandCalls.set(toolCallId, updated);
    const source = this.nativeSource;
    this.nativeSource = {};
    try {
      this.emit(updated);
    } finally {
      this.nativeSource = source;
    }
  }

  private trackSubagentRun(toolCallId: string, parentToolCallId: string | undefined): void {
    if (this.subagentRuns.size >= MAX_TRACKED_TOOLS) throw new Error("Claude native tool identity bound exceeded");
    this.subagentRuns.set(toolCallId, { parentToolCallId });
  }

  private registerToolUse(id: string): void {
    if (!validIdentity(id)) throw new Error("Invalid Claude native tool identity");
    if (this.toolUseIds.size >= MAX_TRACKED_TOOLS) throw new Error("Claude native tool identity bound exceeded");
    this.toolUseIds.add(id);
    this.announcedToolIds.delete(id);
    const session = this.callbacks.getSession();
    if (!session) return;
    session.pendingToolUses.add(id);
  }

  private async result(message: Message): Promise<ClaudeMapOutcome> {
    if (message.is_error === true) return this.resultError(message);
    const usage = usageValue(message);
    this.observeGoal(message);
    this.emitResultMessage(usage);
    this.emitFallback(message);
    const snapshot = this.callbacks.updateUsage(metrics(message, usage));
    // The canonical writer rejects non-hook events after the terminal event, so quota must precede turnComplete.
    await this.emitQuotaUpdate(snapshot);
    this.emitTurnComplete(message, usage);
    this.resetResult();
    this.resetFailureEvidence();
    return "turn_complete";
  }

  /**
   * Close a segment the CLI cut short to answer a steered message. Its text and usage are kept,
   * but the turn goes on, so no turn-complete event is emitted.
   */
  closeAbortedSegment(message: Message): void {
    const usage = usageValue(message);
    this.emitResultMessage(usage);
    this.callbacks.updateUsage(metrics(message, usage));
    this.resetResult();
  }

  private resultError(message: Message): ClaudeMapOutcome {
    if (unrecoverableThinkingError(message.result))
      this.invalidatePoisonedSession();
    else this.emitResultError(message);
    this.resetResult();
    this.resetFailureEvidence();
    return "result_error";
  }

  private invalidatePoisonedSession(): void {
    logger.warn(
      "Claude session poisoned by unmodifiable thinking block; abandoning session",
      { sessionId: this.sessionId, threadId: this.threadId },
    );
    this.callbacks.invalidateSdkSession();
    this.callbacks.markSessionPoisoned();
    this.emit({
      type: AgentEventType.System,
      threadId: this.threadId,
      subtype: "sdk_session_invalidated",
    });
  }

  private emitResultError(message: Message): void {
    const errors = Array.isArray(message.errors) ? message.errors : [];
    const error =
      errors.join(", ") ||
      resultErrorText(message) ||
      "Claude SDK returned an error result";
    logger.error("Claude SDK result error", {
      sessionId: this.sessionId,
      threadId: this.threadId,
      errors,
      subtype: message.subtype,
      payload: message,
    });
    const failure = classifyClaudeFailure({
      assistantError: this.assistantError,
      apiError: stringOrUndefined(message.api_error) ?? this.apiError,
      resultSubtype: stringOrUndefined(message.subtype),
      terminalReason: stringOrUndefined(message.terminal_reason),
      startupFailureReason: stringOrUndefined(message.startup_failure_reason),
      apiErrorStatus: numberValue(message.api_error_status),
      rateLimit: this.lastRateLimit,
      apiRetry: this.lastApiRetry,
    }, Date.now());
    this.emit({ type: AgentEventType.Error, threadId: this.threadId, error, failure });
  }

  private observeGoal(message: Message): void {
    const goal = parseClaudeGoalCommandResult(this.lastAssistantText, message);
    if (goal) this.callbacks.applyNativeGoalCommandResult(goal);
  }

  private emitResultMessage(usage: Usage): void {
    if (!this.lastAssistantText) return;
    this.emitPendingBoundary(true);
    this.emit({
      type: AgentEventType.Message,
      threadId: this.threadId,
      content: this.lastAssistantText,
      tokens: usage.output_tokens ?? null,
    });
  }

  private emitFallback(message: Message): void {
    const requestedModel = this.callbacks.getSession()?.model;
    const actualModel = requestedModel
      ? fallbackModel(objectValue(message.modelUsage), requestedModel)
      : undefined;
    if (requestedModel && actualModel)
      this.emit({
        type: AgentEventType.ModelFallback,
        threadId: this.threadId,
        requestedModel,
        actualModel,
      });
  }

  private resolvedContextWindow(message: Message): number | undefined {
    const cachedWindow = this.lastContextWindow;
    if (cachedWindow && cachedWindow.model === this.callbacks.getSession()?.model) return cachedWindow.tokens;
    return modelUsageWindow(message);
  }

  private emitTurnComplete(message: Message, usage: Usage): void {
    const contextWindow = this.resolvedContextWindow(message);
    this.emit({
      type: AgentEventType.TurnComplete,
      threadId: this.threadId,
      reason: stringOr(
        message.stop_reason,
        stringOr(message.subtype, "end_turn"),
      ),
      costUsd: numberOrNull(message.total_cost_usd),
      tokensIn: this.lastInputTokens ?? inputTokens(usage),
      tokensOut: usage.output_tokens ?? 0,
      contextWindow,
      totalProcessedTokens: inputTokens(usage) + (usage.output_tokens ?? 0),
      cacheReadTokens: usage.cache_read_input_tokens ?? undefined,
      cacheWriteTokens: usage.cache_creation_input_tokens ?? undefined,
      providerId: "claude",
    });
  }

  private async emitQuotaUpdate(snapshot: ClaudeUsageSnapshot): Promise<void> {
    this.callbacks.invalidateUsage();
    this.emit({
      type: AgentEventType.QuotaUpdate,
      threadId: this.threadId,
      providerId: "claude",
      categories: [],
      billingMode: await this.callbacks.resolveBillingMode(),
      ...snapshot,
    });
  }

  private resetResult(): void {
    this.lastAssistantText = "";
    this.boundaryAwaitsStopReason = false;
    this.lastInputTokens = undefined;
  }

  private system(message: Message): ClaudeMapOutcome {
    const subtype = stringOr(message.subtype, "unknown");
    const handler =
      this.systemHandlers.get(subtype) ?? this.unknownSystem.bind(this);
    handler(message);
    return "none";
  }

  private systemInit(message: Message): void {
    if (Array.isArray(message.slash_commands))
      this.callbacks.observeNativeGoalCommands(
        message.slash_commands,
        message.claude_code_version,
      );
  }
  private systemStatus(message: Message): void {
    const active = message.status === "compacting";
    if (active !== this.compacting) {
      this.compacting = active;
      this.emit({
        type: AgentEventType.Compacting,
        threadId: this.threadId,
        active,
      });
    }
  }
  private compactBoundary(message: Message): void {
    const meta = message.compact_metadata as
      { pre_tokens?: number; trigger?: string } | undefined;
    if (meta)
      logger.info("Compact boundary received", {
        threadId: this.threadId,
        preTokens: meta.pre_tokens,
        trigger: meta.trigger,
      });
  }
  private apiRetry(message: Message): void {
    this.lastApiRetry = { attempt: numberValue(message.attempt), maxRetries: numberValue(message.max_retries) };
    this.emit({
      type: AgentEventType.ApiRetry,
      threadId: this.threadId,
      reason: stringOr(message.error, "unknown"),
      attempt: numberValue(message.attempt),
      maxRetries: numberValue(message.max_retries),
      delayMs: numberValue(message.retry_delay_ms),
      errorStatus: numberValue(message.error_status),
    });
  }
  private hookStarted(message: Message): void {
    const hookName = stringOr(message.hook_name, "unknown");
    if (
      hookName.startsWith("SessionStart") &&
      this.callbacks.isSessionStartHookSuppressed()
    )
      return;
    const toolName =
      typeof message.tool_name === "string" ? message.tool_name : undefined;
    this.emit({
      type: AgentEventType.HookStarted,
      threadId: this.threadId,
      hookName,
      hookType: toolName ? "permission" : "stop",
      ...(toolName ? { toolName } : {}),
    });
  }
  private hookProgress(message: Message): void {
    this.emit({
      type: AgentEventType.HookProgress,
      threadId: this.threadId,
      hookName: stringOr(message.hook_name, "unknown"),
      output: stringOr(message.output, ""),
    });
  }
  private hookResponse(message: Message): void {
    const hookName = stringOr(message.hook_name, "unknown");
    if (
      hookName.startsWith("SessionStart") &&
      this.callbacks.isSessionStartHookSuppressed()
    ) {
      this.callbacks.clearSessionStartHookSuppression();
      return;
    }
    this.emit({
      type: AgentEventType.HookCompleted,
      threadId: this.threadId,
      hookName,
      exitCode: numberValue(message.exit_code) ?? 1,
      durationMs: numberValue(message.duration_ms) ?? 0,
      didBlock: Boolean(message.did_block),
    });
  }
  private unknownSystem(message: Message): void {
    this.emit({
      type: AgentEventType.System,
      threadId: this.threadId,
      subtype: stringOr(message.subtype, "unknown"),
    });
  }

  private standaloneToolUse(message: Message): ClaudeMapOutcome {
    const toolCallId = stringValue(message.id);
    this.rememberToolParent(toolCallId);
    if (toolCallId && this.toolUseIds.has(toolCallId)) return "none";
    if (toolCallId) this.registerToolUse(toolCallId);
    const toolName = stringOr(
      message.tool_name,
      stringOr(message.name, "unknown"),
    );
    const parentToolCallId = parentId(message);
    this.rememberLaunchLabel(toolCallId, toolName, firstObjectValue(message.tool_input, message.input));
    logger.debug("Claude ToolUse from tool_use message", {
      toolId: toolCallId,
      toolName,
      parent_tool_use_id: parentToolCallId ?? null,
    });
    this.emitCommandUse({
      type: AgentEventType.ToolUse,
      threadId: this.threadId,
      toolCallId,
      toolName,
      toolInput: canonicalToolInput(toolName, firstObjectValue(message.tool_input, message.input)),
      parentToolCallId,
    });
    return "none";
  }

  private toolResult(message: Message): ClaudeMapOutcome {
    const toolCallId = stringValue(message.tool_use_id);
    // Claude reports a permission refusal as is_error. The permission callback already settled it.
    if (this.deniedCommands.has(toolCallId)) return "none";
    this.commandCalls.delete(toolCallId);
    const output = toolResultText(message.content);
    if (toolCallId)
      this.callbacks.getSession()?.pendingToolUses.delete(toolCallId);
    // A failed result would persist the call as failed. Leaving it running lets
    // the cancelled turn settle it as cancelled, which the roster reads as stopped.
    if (message.is_error === true && CLAUDE_USER_INTERRUPT_RESULTS.has(output)) return "none";
    this.emit({
      type: AgentEventType.ToolResult,
      threadId: this.threadId,
      toolCallId,
      output,
      isError: Boolean(message.is_error),
    });
    return "none";
  }
  private user(message: Message): ClaudeMapOutcome {
    const user = objectValue(message.message);
    const results = Array.isArray(user.content)
      ? user.content.map(objectValue).filter((block) => block.type === "tool_result") : [];
    const launched = backgroundLaunch(message, results);
    const executionId = this.callbacks.liveExecutionId();
    if (launched && executionId) this.holdBackgroundTool(launched, executionId);
    else for (const block of results) this.toolResult(block);
    return "none";
  }
  /** An async launch result only acknowledges the start; the call runs on until its task notification. */
  private holdBackgroundTool(launch: BackgroundLaunch, executionId: string): void {
    const { toolCallId, taskId, toolName } = launch;
    this.callbacks.getSession()?.pendingToolUses.delete(toolCallId);
    if (!this.backgroundTools.has(toolCallId) && this.backgroundTools.size >= MAX_TRACKED_TOOLS)
      throw new Error("Claude background tool bound exceeded");
    const labels = this.launchLabels.get(toolCallId);
    this.launchLabels.delete(toolCallId);
    const kind = toolName === "Agent" ? "subagent" : "command";
    this.backgroundTools.set(toolCallId, { executionId, kind, taskId, startedAt: Date.now(), label: labels?.task ?? toolName });
    this.backgroundDirty = true;
    this.emit({ type: AgentEventType.ToolBackgrounded, threadId: this.threadId, toolCallId,
      kind, label: labels?.call ?? "",
      ...(validIdentity(taskId, 256) && { taskId }) });
  }
  private streamEvent(message: Message): ClaudeMapOutcome {
    const event = objectValue(message.event);
    const usage = (event.message as { usage?: Usage } | undefined)?.usage;
    if (event.type === "message_delta" && !parentId(message)) this.settleBoundaryFromDelta(event);
    if (event.type === "message_start") this.startReasoningMessage(event);
    if (event.type === "message_start" && usage)
      this.emitContextEstimate(usage);
    if (event.type === "content_block_start") {
      this.openReasoningBlock(event);
      this.announceToolUse(event, parentId(message));
    }
    if (event.type === "content_block_delta")
      this.emitDelta(objectValue(event.delta), event.index);
    if (event.type === "content_block_stop") this.closeReasoningBlock(event.index);
    return "none";
  }
  private settleBoundaryFromDelta(event: Message): void {
    const stopReason = objectValue(event.delta).stop_reason;
    if (typeof stopReason === "string") this.emitPendingBoundary(finalStopReason(stopReason));
  }
  private startReasoningMessage(event: Message): void {
    this.reasoningItemByBlock.clear();
    const messageId = validIdentity(objectValue(event.message).id);
    this.reasoningMessageKey = messageId && messageId.length <= MAX_REASONING_MESSAGE_KEY
      ? messageId : `message-${++this.reasoningMessageOrdinal}`;
  }
  /** Thinking and redacted thinking open a row at the block's true start; redacted blocks never carry text. */
  private openReasoningBlock(event: Message): void {
    const type = objectValue(event.content_block).type;
    if ((type !== "thinking" && type !== "redacted_thinking") || typeof event.index !== "number") return;
    this.reasoningMessageKey ??= `message-${++this.reasoningMessageOrdinal}`;
    const reasoningItemId = `${this.reasoningMessageKey}:thinking:${event.index}`;
    this.reasoningItemByBlock.set(event.index, reasoningItemId);
    this.emitReasoningDelta("", reasoningItemId);
  }
  /**
   * The API names a tool at content_block_start, but the assistant message that carries its input
   * arrives only after the input JSON has streamed, which for a Write or a long command takes seconds.
   * Announcing the call here lets the live row name it from its start; `emitToolUse` completes the
   * same call, and the server and renderer merge a repeated id while its input is still empty.
   * Kinds that read their input to build their row (subagent, task list, plan) wait for the full call.
   */
  private announceToolUse(event: Message, parentToolCallId: string | undefined): void {
    const block = objectValue(event.content_block);
    if (block.type !== "tool_use") return;
    const toolCallId = validIdentity(block.id);
    const toolName = validIdentity(block.name);
    if (!toolCallId || !toolName || this.toolUseIds.has(toolCallId) || this.announcedToolIds.has(toolCallId)) return;
    if (WAITS_FOR_INPUT.has(legacyToolKind(toolName))) return;
    if (this.announcedToolIds.size >= MAX_TRACKED_TOOLS) throw new Error("Claude native tool identity bound exceeded");
    // Text streamed before this tool is narration that led to it. Its message is still awaiting a stop reason,
    // so settle it first; otherwise the tool row lands ahead of the sentence that introduced it.
    if (!parentToolCallId) this.emitPendingBoundary(false);
    this.announcedToolIds.add(toolCallId);
    this.rememberToolParent(toolCallId);
    this.emit({ type: AgentEventType.ToolUse, threadId: this.threadId, toolCallId, toolName, toolInput: {}, parentToolCallId });
  }
  private closeReasoningBlock(index: unknown): void {
    if (typeof index !== "number") return;
    const reasoningItemId = this.reasoningItemByBlock.get(index);
    if (!reasoningItemId) return;
    this.reasoningItemByBlock.delete(index);
    this.emitReasoningDelta("", reasoningItemId, true);
  }
  private emitThinkingDelta(text: unknown, index: unknown): void {
    const reasoningItemId = typeof index === "number" ? this.reasoningItemByBlock.get(index) : undefined;
    if (!reasoningItemId || typeof text !== "string") return;
    for (let start = 0, chunk = 0; start < text.length; start += MAX_REASONING_DELTA_LENGTH, chunk++) {
      this.emit({ type: AgentEventType.ReasoningDelta, threadId: this.threadId,
        delta: text.slice(start, start + MAX_REASONING_DELTA_LENGTH), reasoningItemId }, chunk);
    }
  }
  private emitReasoningDelta(delta: string, reasoningItemId: string, done?: true): void {
    this.emit({
      type: AgentEventType.ReasoningDelta,
      threadId: this.threadId,
      delta,
      reasoningItemId,
      ...(done ? { done } : {}),
    });
  }
  private emitContextEstimate(usage: Usage): void {
    this.lastInputTokens = inputTokens(usage);
    if (this.lastInputTokens > 0)
      this.emit({
        type: AgentEventType.ContextEstimate,
        threadId: this.threadId,
        tokensIn: this.lastInputTokens,
      });
  }
  private emitDelta(delta: Message, index: unknown): void {
    if (delta.type === "thinking_delta") this.emitThinkingDelta(delta.thinking, index);
    if (
      delta.type === "text_delta" &&
      typeof delta.text === "string" &&
      delta.text
    )
      this.emitTextDelta(delta.text);
    if (
      delta.type === "input_json_delta" &&
      typeof delta.partial_json === "string" &&
      delta.partial_json
    )
      this.emit({
        type: AgentEventType.ToolInputDelta,
        threadId: this.threadId,
        partialJson: delta.partial_json,
      });
  }
  /**
   * Leaves `isFinalResponse` unset: whether this text is narration or the answer is known only
   * from the message's `stop_reason`, which arrives after the text. Guessing "final" once a tool
   * had run hid every later narration from the live timeline; the boundary classifies it instead.
   */
  private emitTextDelta(delta: string): void {
    this.emit({ type: AgentEventType.TextDelta, threadId: this.threadId, delta });
  }
  private toolProgress(message: Message): ClaudeMapOutcome {
    const toolCallId = stringValue(message.tool_use_id);
    const command = this.commandCalls.get(toolCallId);
    if (this.deniedCommands.has(toolCallId) || command?.phase === "waiting") return "none";
    if (command?.phase === "queued") this.updateCommandStatus(toolCallId, "running");
    if (toolCallId)
      this.emit({
        type: AgentEventType.ToolProgress,
        threadId: this.threadId,
        toolCallId,
        toolName: stringOr(message.tool_name, "unknown"),
        elapsedSeconds: numberValue(message.elapsed_time_seconds) ?? 0,
      });
    return "none";
  }
  private rateLimit(message: Message): ClaudeMapOutcome {
    const info = message.rate_limit_info as
      | {
          status?: string;
          resetsAt?: number;
          rateLimitType?: string;
          utilization?: number;
        }
      | undefined;
    const active = info?.status === undefined ? undefined : RATE_LIMIT_ACTIVE_BY_STATUS.get(info.status);
    if (!info || active === undefined) return "none";
    this.lastRateLimit = { status: info.status, resetsAt: info.resetsAt, rateLimitType: info.rateLimitType };
    this.emit(active
      ? {
        type: AgentEventType.RateLimited,
        threadId: this.threadId,
        active: true,
        retryAfterMs: info.resetsAt
          ? Math.max(0, info.resetsAt * 1000 - Date.now())
          : undefined,
        limitType: info.rateLimitType,
        utilization: info.utilization,
      }
      : { type: AgentEventType.RateLimited, threadId: this.threadId, active: false });
    return "none";
  }
  /** `chunk` numbers the pieces one native event was split into; each piece needs its own replay identity. */
  private emit(event: AgentEvent, chunk = 0): void {
    event = withToolMetadata(event);
    const toolId = "toolCallId" in event ? event.toolCallId : undefined;
    const exactParent = readParentEvidence(this.nativeSource);
    const parent = exactParent.kind === "absent" && toolId
      ? this.toolParents.get(toolId) ?? exactParent : exactParent;
    const sourceIdentities: ProviderIdentity[] = [];
    const nativeEventId = chunkNativeEventId(validIdentity(this.nativeSource.uuid), chunk);
    const nativeItemId = toolId || validIdentity(objectValue(this.nativeSource.message).id);
    if (nativeItemId) sourceIdentities.push({ providerId: "claude", scope: "item", value: nativeItemId, provenance: "native" });
    if (parent.kind === "native") sourceIdentities.push({ providerId: "claude", scope: "parentItem", value: parent.id, provenance: "native" });
    this.callbacks.emit(event, { parent, sourceIdentities, ...(nativeEventId && { nativeEventId }) });
  }
  private rememberToolParent(toolId: string): void {
    if (!toolId) return;
    const parent = readParentEvidence(this.nativeSource);
    const existing = this.toolParents.get(toolId);
    if (existing && parent.kind !== "absent" && JSON.stringify(existing) !== JSON.stringify(parent)) {
      throw new Error(`Conflicting Claude native parent for tool ${toolId}`);
    }
    if (parent.kind === "absent") return;
    if (!existing && this.toolParents.size >= MAX_TRACKED_TOOLS) throw new Error("Claude native tool identity bound exceeded");
    this.toolParents.set(toolId, parent);
  }
}

interface BackgroundLaunch { toolCallId: string; taskId?: string; toolName: "Bash" | "Agent" }

/**
 * The SDK reports a launch on the message, so it only names a call when the message carries one result.
 * Bash reports its task as `backgroundTaskId`; a background Agent reports `async_launched` with its agent id.
 */
function backgroundLaunch(message: Message, results: readonly Message[]): BackgroundLaunch | undefined {
  const result = objectValue(message.tool_use_result);
  const bashTaskId = validIdentity(result.backgroundTaskId);
  if ((!bashTaskId && result.status !== "async_launched") || results.length !== 1) return undefined;
  const toolCallId = validIdentity(results[0]?.tool_use_id);
  if (!toolCallId) return undefined;
  return bashTaskId
    ? { toolCallId, taskId: bashTaskId, toolName: "Bash" }
    : { toolCallId, taskId: validIdentity(result.agentId), toolName: "Agent" };
}

function launchLabel(value: string): string {
  let end = Math.min(value.length, MAX_LAUNCH_LABEL_UTF16_UNITS);
  const last = value.charCodeAt(end - 1);
  if (end < value.length && last >= 0xD800 && last <= 0xDBFF) end--;
  return value.slice(0, end);
}
function validIdentity(value: unknown, maxLength = 512): string | undefined {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maxLength ? value : undefined;
}
/** The first piece keeps the native id, so events saved before chunking existed keep their replay identity. */
function chunkNativeEventId(nativeEventId: string | undefined, chunk: number): string | undefined {
  return nativeEventId && chunk > 0 ? `${nativeEventId}:chunk:${chunk}` : nativeEventId;
}
function readParentEvidence(message: Message): ClaudeParentEvidence {
  if (!("parent_tool_use_id" in message)) return { kind: "absent" };
  if (message.parent_tool_use_id === null) return { kind: "root" };
  const id = validIdentity(message.parent_tool_use_id);
  if (!id) throw new Error("Invalid Claude native parent identity");
  return { kind: "native", id };
}

/** Claude sends rich results as content blocks; keep their text so stored summaries read as prose, not JSON. */
function toolResultText(content: unknown): string {
  if (typeof content === "string") return subagentReport(content);
  if (Array.isArray(content)) {
    const texts = content.map(objectValue).filter((block) => block.type === "text").map((block) => stringValue(block.text))
      .filter((text) => !AGENT_RESUME_TRAILER.test(text));
    if (texts.length > 0) return subagentReport(texts.join("\n"));
  }
  return JSON.stringify(content ?? "");
}
/** Keeps only the subagent's own report from a framed hand-back; other text passes through. */
function subagentReport(text: string): string {
  const lines = text.split("\n");
  const frame = lines.findIndex((line) => line.startsWith(HANDBACK_FRAME_PREFIX));
  if (frame === -1) return text;
  const report: string[] = [];
  for (const line of lines.slice(frame + 1)) {
    if (!line.startsWith(HANDBACK_REPORT_INDENT)) break;
    report.push(line.slice(HANDBACK_REPORT_INDENT.length));
  }
  return report.join("\n");
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}
/** The model a subagent message ran on; the CLI labels messages it wrote itself, such as API errors, `<synthetic>`. */
function runModel(value: unknown): string | undefined {
  return typeof value === "string" && value !== "<synthetic>" ? validIdentity(value) : undefined;
}
function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
/** Node system errors carry their errno name in `code`, e.g. "ECONNRESET". */
function nodeErrorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}
function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}
function numberValue(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}
function numberOrNull(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}
const WAITS_FOR_INPUT: ReadonlySet<ToolKind> = new Set(["subagent", "task-list", "plan", "approval-review"]);

/** Claude names an Agent's type `subagent_type`; the shared tool input contract reads `subagentType`. */
function canonicalToolInput(toolName: string, input: Message): Message {
  const subagentType = toolName === "Agent" ? validIdentity(input.subagent_type) : undefined;
  return subagentType ? { ...input, subagentType } : input;
}
function objectValue(value: unknown): Message {
  return objectOrUndefined(value) ?? {};
}
function objectOrUndefined(value: unknown): Message | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Message)
    : undefined;
}
function firstObjectValue(first: unknown, second: unknown): Message {
  return objectOrUndefined(first) ?? objectValue(second);
}
function parentId(message: Message): string | undefined {
  return typeof message.parent_tool_use_id === "string" &&
    message.parent_tool_use_id.length > 0
    ? message.parent_tool_use_id
    : undefined;
}
function resultErrorText(message: Message): string {
  if (typeof message.result === "string") return message.result;
  try {
    return (
      JSON.stringify(message.result ?? message) ||
      "Claude SDK returned an error result"
    );
  } catch {
    return "Claude SDK returned an error result";
  }
}
function finalStopReason(reason: string | null): boolean {
  return (
    reason === "end_turn" ||
    reason === "stop_sequence" ||
    reason === "max_tokens"
  );
}
function usageValue(message: Message): Usage {
  return objectValue(message.usage) as Usage;
}
function inputTokens(usage: Usage): number {
  return (
    (usage.input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0)
  );
}
function modelUsageWindow(message: Message): number | undefined {
  const models = objectValue(message.modelUsage) as Record<
    string,
    { contextWindow?: number }
  >;
  const contextWindow = Object.values(models).find(
    (item) =>
      typeof item.contextWindow === "number" &&
      Number.isFinite(item.contextWindow),
  )?.contextWindow;
  return contextWindow;
}
function metrics(message: Message, usage: Usage): ClaudeUsageMetrics {
  const serviceTier = usage.service_tier;
  return {
    costUsd: numberValue(message.total_cost_usd),
    numTurns: numberValue(message.num_turns),
    durationMs: numberValue(message.duration_ms),
    serviceTier:
      serviceTier === "standard" ||
      serviceTier === "priority" ||
      serviceTier === "batch"
        ? serviceTier
        : undefined,
  };
}
function fallbackModel(
  modelUsage: Message,
  requested: string,
): string | undefined {
  const models = Object.keys(modelUsage);
  const usedRequested = models.some(
    (model) =>
      model === requested ||
      (model.startsWith(`${requested}-`) &&
        /^\d{8}$/.test(model.slice(requested.length + 1))),
  );
  return usedRequested ? undefined : models[0];
}
function unrecoverableThinkingError(value: unknown): boolean {
  return (
    typeof value === "string" &&
    /`?(?:thinking|redacted_thinking)`?[^]*?blocks in the latest assistant message cannot be modified/.test(
      value,
    )
  );
}
