import { diag } from "@mcode/shared/diagnostics";
import * as NodeFSPromises from "node:fs/promises";
import { approvalReceipt } from "../../../approvals/approval-receipt.js";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import type {
  Client,
  PermissionOption,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
} from "@agentclientprotocol/sdk";
import { logger } from "@mcode/shared";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Effect, Fiber, type Scope } from "effect";
import { AgentEventType } from "@mcode/contracts/events/agent-event";
import { PLAN_MAX_CONTENT_CHARS } from "@mcode/contracts/models/plan";
import type { AgentEvent } from "@mcode/contracts/events/agent-event";
import type { ApprovalOutcome, ApprovalRequestBody, ApprovalRequestEnvelope, ApprovalResponse, ApprovalRespondResult } from "@mcode/contracts/models/approval";
import { approvalChoice, approvalOutcome } from "../../../approval-scope.js";
import type { CursorProviderPorts } from "../../../factory-types.js";
import { buildCursorAskQuestionExtResponse } from "./cursor-acp-ask-question.js";
import {
  mapResponseToAcpOutcome,
  pickFullAccessAllowOption,
  synthesizeCursorAcpApprovalRequest,
} from "./cursor-acp-permission-mapper.js";
import {
  shouldEmitCursorSessionTrace,
  summarizeCursorSessionNotification,
  summarizeEmittedAgentEventsForTrace,
} from "./cursor-acp-session-trace.js";
import { cursorTaskExtToAgentEvents } from "./cursor-acp-task.js";
import { extractCursorCreatePlanMarkdown } from "./cursor-create-plan.js";
import { createCursorAcpTurnState, mapCursorAcpSessionNotification } from "./cursor-acp-event-mapper.js";
import { cursorUpdateTodosExtNotificationToAgentEvents } from "../events/cursor-todo-snapshot.js";
import type { CursorAcpSessionEntry } from "../cursor-session-state.js";

const UNSUPPORTED_RESULT = Object.freeze({ outcome: { outcome: "unsupported" as const } });

type AcpExtMethodResponse = Awaited<ReturnType<NonNullable<Client["extMethod"]>>>;

interface PendingAcpPermission {
  entry: { connection: Pick<CursorAcpSessionEntry["connection"], "signal">; child: Pick<CursorAcpSessionEntry["child"], "exitCode"> };
  publish: (event: AgentEvent) => void;
  unanswerable?: boolean;
  mcodeSessionId: string;
  threadId: string;
  options: PermissionOption[];
  request: ApprovalRequestEnvelope & { body: ApprovalRequestBody };
  resolve: (value: RequestPermissionResponse) => void;
}

/** Supplies host-facing effects for the ACP client bridge. */
export interface CursorAcpClientBridgeDeps {
  effect?: { runner: BoundaryRunner<never>; sessionScope: (sessionId: string) => Scope.Scope };
  settings: CursorProviderPorts["settings"];
  publishEvent: (entry: CursorAcpSessionEntry, event: AgentEvent) => void;
  publishNativeTurnDiff: (entry: CursorAcpSessionEntry, update: SessionNotification["update"]) => void;
  emitApprovalRequest: (request: ApprovalRequestEnvelope) => void;
  emitApprovalResolved: (payload: { requestId: string; threadId: string; outcome: ApprovalOutcome }) => void;
  emitPlanCaptured: (args: { threadId: string; markdown: string; source: "native" | "fence" }, entry: CursorAcpSessionEntry) => void;
}

/** Bridges ACP callbacks to Mcode events, permissions, and workspace file access. */
export class CursorAcpClientBridge {
  private readonly pendingPermissions = new Map<string, PendingAcpPermission>();
  private readonly planQuestionModeThreads = new Set<string>();

  constructor(private readonly deps: CursorAcpClientBridgeDeps) {}

  /** Marks whether a thread should surface Cursor's native questions to the user. */
  setPlanQuestionMode(threadId: string, enabled: boolean): void {
    if (enabled) this.planQuestionModeThreads.add(threadId);
    else this.planQuestionModeThreads.delete(threadId);
  }

  /** Resolves an outstanding Cursor permission request. */
  async resolveApproval(requestId: string, response: ApprovalResponse): Promise<ApprovalRespondResult> {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) return { status: "not_pending" };
    if ("autoDeny" in response) pending.unanswerable = true;
    if (pending.entry.connection.signal.aborted || pending.entry.child.exitCode !== null) {
      return { status: "failed", message: "The ACP connection is closed" };
    }
    const choice = approvalChoice(pending.request.body, response);
    if (!choice && !("autoDeny" in response)) return { status: "failed", message: "The approval choice is unavailable" };
    const outcome = mapResponseToAcpOutcome(response, pending.options);
    this.pendingPermissions.delete(requestId);
    pending.resolve({ outcome });
    await Promise.resolve();
    this.publishApprovalDecision(pending, approvalOutcome(choice, response));
    return { status: "resolved" };
  }

  /** Lists outstanding permission requests for one thread. */
  listPendingApprovals(threadId?: string): ApprovalRequestEnvelope[] {
    return [...this.pendingPermissions.values()]
      .filter((pending) => threadId === undefined || pending.threadId === threadId)
      .map((pending) => pending.request);
  }

  /** Cancels permissions owned by a session that is stopping. */
  cancelPendingForSession(mcodeSessionId: string, reason: "session_stopped" | "turn_ended" = "session_stopped"): void {
    for (const [requestId, pending] of this.pendingPermissions) {
      if (pending.mcodeSessionId !== mcodeSessionId) continue;
      this.pendingPermissions.delete(requestId);
      pending.resolve({ outcome: { outcome: "cancelled" } });
      this.publishApprovalDecision(pending, { status: "cancelled", reason: pending.unanswerable ? "unanswerable" : reason });
    }
  }

  /** Cancels every permission request during provider shutdown. */
  cancelAllPending(): void {
    for (const [requestId, pending] of this.pendingPermissions) {
      this.pendingPermissions.delete(requestId);
      pending.resolve({ outcome: { outcome: "cancelled" } });
      this.publishApprovalDecision(pending, { status: "cancelled", reason: pending.unanswerable ? "unanswerable" : "session_stopped" });
    }
    this.pendingPermissions.clear();
    this.planQuestionModeThreads.clear();
  }

  private publishApprovalDecision(pending: PendingAcpPermission, outcome: ApprovalOutcome): void {
    pending.publish(approvalReceipt(pending.request, outcome));
    this.deps.emitApprovalResolved({ requestId: pending.request.requestId, threadId: pending.threadId, outcome });
  }

  /** Creates the ACP client callbacks for one Cursor subprocess. */
  createClient(entry: CursorAcpSessionEntry): Client {
    const emitAcpEvent = (event: AgentEvent): void => {
      this.deps.publishEvent(entry, event);
    };
    return {
      requestPermission: async (request) => this.requestPermission(entry, request, emitAcpEvent),
      sessionUpdate: async (params) => this.deliverSessionUpdate(entry, params),
      readTextFile: async (request) => ({ content: await this.readWorkspaceFile(entry.cwd, request.path) }),
      writeTextFile: async (request) => {
        await this.writeWorkspaceFile(entry.cwd, request.path, request.content);
        return {};
      },
      extMethod: async (method, params) => this.handleExtMethod(entry, emitAcpEvent, method, params),
      extNotification: async (method, params) => {
        const record = toRecord(params);
        if (method !== "cursor/update_todos" || !record) return;
        for (const event of cursorUpdateTodosExtNotificationToAgentEvents(
          entry.threadId,
          record,
          entry.todoSnapshot,
        )) {
          emitAcpEvent(event);
        }
      },
    };
  }

  private handleExtMethod(
    entry: CursorAcpSessionEntry,
    emitAcpEvent: (event: AgentEvent) => void,
    method: string,
    params: unknown,
  ): AcpExtMethodResponse {
    switch (method) {
      case "cursor/ask_question":
        return this.handleAskQuestionExtMethod(entry, emitAcpEvent, params);
      case "cursor/create_plan":
        return this.handleCreatePlanExtMethod(entry, params);
      case "cursor/task":
        return this.handleTaskExtMethod(entry, emitAcpEvent, params);
      case "cursor/update_todos":
        return this.handleUpdateTodosExtMethod(entry, emitAcpEvent, params);
      default:
        logger.debug("Cursor ACP extMethod unhandled", { threadId: entry.threadId, method });
        return UNSUPPORTED_RESULT;
    }
  }

  private handleAskQuestionExtMethod(
    entry: CursorAcpSessionEntry,
    emitAcpEvent: (event: AgentEvent) => void,
    params: unknown,
  ): AcpExtMethodResponse {
    const cursorPrefs = this.deps.settings.get().provider.cursor;
    const record = toRecord(params) ?? {};
    const autoAnswer =
      !this.planQuestionModeThreads.has(entry.threadId) && cursorPrefs.autoAnswerAskQuestions;
    return buildCursorAskQuestionExtResponse(record, autoAnswer, (summary) => {
      logger.info("Cursor ask_question resolved automatically", {
        threadId: entry.threadId,
        detail: summary.lines,
      });
      if (!cursorPrefs.echoAskQuestionsToTimeline) return;
      const clip = summary.lines.join(" · ").slice(0, 900);
      emitAcpEvent({
        type: AgentEventType.System,
        threadId: entry.threadId,
        subtype: `cursor:ask_question:auto:${clip}`,
      } satisfies AgentEvent);
    });
  }

  private handleCreatePlanExtMethod(
    entry: CursorAcpSessionEntry,
    params: unknown,
  ): AcpExtMethodResponse {
    const record = toRecord(params) ?? {};
    const planMarkdown = extractCursorCreatePlanMarkdown(record);
    if (planMarkdown && planMarkdown.length > PLAN_MAX_CONTENT_CHARS) {
      logger.warn("Ignoring oversized native plan capture", { threadId: entry.threadId, length: planMarkdown.length });
      return { outcome: { outcome: "rejected" }, message: "The plan is too long for the client to capture. Shorten it and call create_plan again." };
    } else if (planMarkdown) {
      this.deps.emitPlanCaptured({ threadId: entry.threadId, markdown: planMarkdown, source: "native" }, entry);
      return { outcome: { outcome: "cancelled", feedback: "Keep this plan for review. Do not implement." } };
    }
    logger.warn("cursor/create_plan missing plan markdown", {
      threadId: entry.threadId,
      keys: Object.keys(record),
    });
    return { outcome: { outcome: "cancelled", feedback: "The plan text was missing. Put the full plan in an mcode-plan fence in your reply." } };
  }

  private handleTaskExtMethod(
    entry: CursorAcpSessionEntry,
    emitAcpEvent: (event: AgentEvent) => void,
    params: unknown,
  ): AcpExtMethodResponse {
    const record = toRecord(params);
    if (!entry.activeTurnState || !record) return UNSUPPORTED_RESULT;
    for (const event of cursorTaskExtToAgentEvents(entry.threadId, record, entry.activeTurnState)) {
      emitAcpEvent(event);
    }
    return {};
  }

  private handleUpdateTodosExtMethod(
    entry: CursorAcpSessionEntry,
    emitAcpEvent: (event: AgentEvent) => void,
    params: unknown,
  ): AcpExtMethodResponse {
    const record = toRecord(params);
    if (!record) return UNSUPPORTED_RESULT;
    for (const event of cursorUpdateTodosExtNotificationToAgentEvents(
      entry.threadId,
      record,
      entry.todoSnapshot,
    )) {
      emitAcpEvent(event);
    }
    return {};
  }

  /** Handles a protocol permission request for one live Cursor session. */
  async requestPermission(
    entry: Pick<CursorAcpSessionEntry, "permissionMode" | "threadId" | "mcodeSessionId"> & PendingAcpPermission["entry"],
    params: RequestPermissionRequest,
    publish: (event: AgentEvent) => void,
  ): Promise<RequestPermissionResponse> {
    // A late native callback must not reopen a session scope after its child was released.
    if (entry.connection.signal.aborted || entry.child.exitCode !== null) {
      return { outcome: { outcome: "cancelled" } };
    }
    if (entry.permissionMode === "full") {
      const optionId = pickFullAccessAllowOption(params.options);
      return optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } };
    }

    const requestId = NodeCrypto.randomUUID();
    const toolTitle = typeof params.toolCall.title === "string" ? params.toolCall.title : "Tool";
    const body = synthesizeCursorAcpApprovalRequest({
      toolTitle,
      rawToolInput: params.toolCall.rawInput,
      toolCallId: params.toolCall.toolCallId,
      kind: params.toolCall.kind,
      content: params.toolCall.content,
      options: params.options,
    });
    const request = { requestId, threadId: entry.threadId, body };
    return await new Promise((resolve) => {
      const runner = this.deps.effect?.runner ?? { run: runBoundary, start: startBoundary };
      runner.start(Effect.withFiber((fiber) => {
        if (this.deps.effect) Fiber.runIn(fiber, this.deps.effect.sessionScope(entry.mcodeSessionId));
        return Effect.callback<void>((resume) => {
          const pending: PendingAcpPermission = {
            entry,
            publish,
            mcodeSessionId: entry.mcodeSessionId,
            threadId: entry.threadId,
            options: params.options,
            request,
            resolve: (value) => { resolve(value); resume(Effect.void); },
          };
          this.pendingPermissions.set(requestId, pending);
          queueMicrotask(() => {
            if (this.pendingPermissions.has(requestId)) this.deps.emitApprovalRequest(request);
          });
          return Effect.sync(() => {
            if (!this.pendingPermissions.delete(requestId)) return;
            resolve({ outcome: { outcome: "cancelled" } });
            this.publishApprovalDecision(pending, { status: "cancelled", reason: pending.unanswerable ? "unanswerable" : "session_stopped" });
          });
        });
      }).pipe(Effect.onInterrupt(() => Effect.sync(() => resolve({ outcome: { outcome: "cancelled" } })))));
    });
  }

  /** Maps an ACP session notification only while its originating turn is active. */
  async deliverSessionUpdate(
    entry: CursorAcpSessionEntry,
    params: SessionNotification,
  ): Promise<void> {
    if (!entry.acpSessionId || params.sessionId !== entry.acpSessionId || !entry.activeTurnState) return;
    const opening = !entry.acpRuntime.state.sessionId;
    const turnState = opening ? (entry.replayTurnState ??= createCursorAcpTurnState()) : entry.activeTurnState;
    if (!opening) this.deps.publishNativeTurnDiff(entry, params.update);
    const mapped = mapCursorAcpSessionNotification(
      params,
      entry.threadId,
      turnState,
      entry.todoSnapshot,
    );
    if (shouldEmitCursorSessionTrace(params, mapped.length)) {
      diag.emit("cursor.wire", { th: entry.threadId }, () => ({
        raw: summarizeCursorSessionNotification(params),
        mapped: summarizeEmittedAgentEventsForTrace(mapped),
      }));
    }
    // session/load and resume replay saved history before the session id is set. Mapping it keeps the replay
    // and todo state current; publishing it would show old output as progress in the new turn.
    if (opening) return;
    for (const event of mapped) {
      this.deps.publishEvent(entry, event);
    }
  }

  /** Reads a UTF-8 file only when its resolved path stays inside the workspace. */
  async readWorkspaceFile(cwd: string, filePath: string): Promise<string> {
    const root = NodePath.resolve(cwd);
    const resolved = NodePath.resolve(root, filePath);
    if (resolved !== root && !resolved.startsWith(root + NodePath.sep)) {
      throw new Error("Path outside workspace");
    }
    try {
      return await NodeFSPromises.readFile(resolved, "utf-8");
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error)) throw error;
      return "";
    }
  }

  /** Writes a UTF-8 file only when its resolved path stays inside the workspace. */
  async writeWorkspaceFile(cwd: string, filePath: string, content: string): Promise<void> {
    const root = NodePath.resolve(cwd);
    const resolved = NodePath.resolve(root, filePath);
    if (resolved !== root && !resolved.startsWith(root + NodePath.sep)) {
      throw new Error("Path outside workspace root");
    }
    await NodeFSPromises.mkdir(NodePath.dirname(resolved), { recursive: true });
    await NodeFSPromises.writeFile(resolved, content, "utf-8");
  }
}

function toRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}
