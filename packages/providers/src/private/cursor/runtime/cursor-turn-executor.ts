import type { ClientSideConnection } from "@agentclientprotocol/sdk";
import { startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Cause, Effect, Exit, Fiber, Result, Scope } from "effect";
import { logger } from "@mcode/shared";
import { AgentEventType } from "@mcode/contracts/events/agent-event";
import type { AgentEvent } from "@mcode/contracts/events/agent-event";
import type { AttachmentMeta } from "@mcode/contracts/models/attachment";
import type { MessageMention } from "@mcode/contracts/models/mention";
import type { CursorProviderPorts } from "../../../factory-types.js";
import { buildCursorAcpPromptBlocks } from "../instructions/cursor-acp-prompt.js";
import {
  buildCursorAgentGuidanceMarkdown,
  formatCursorSkillsAndCommandsForPrompt,
} from "../instructions/cursor-agent-guidance.js";
import {
  readCursorUserInstructions,
  rewriteCursorCommandMentionsAsLinks,
} from "../instructions/cursor-prompt.js";
import { resolveCursorStickyInstructionBlob } from "../instructions/cursor-acp-sticky-instructions.js";
import {
  buildCursorAcpContinueAfterDisconnectPrompt,
  ACP_CONNECTION_CLOSED_MESSAGE,
  computeCursorRateLimitBackoffMs,
  cursorHttpStatus,
  interruptibleDelayEffect,
  isLikelyTransientCursorPromptFailure,
  looksLikeAcpConnectionClosed,
  looksLikeCursorRateLimit,
  shouldSuppressCursorPromptError,
} from "../acp/cursor-acp-transient-retry.js";
import { createCursorAcpTurnState } from "../acp/cursor-acp-event-mapper.js";
import {
  classifyCursorEndTurnNotice,
  classifyCursorFailure,
  type CursorEndTurnNotice,
} from "../acp/cursor-failure-classifier.js";
import { cursorSessionRecoveryErrorMessage } from "../acp/cursor-session-recovery-error.js";
import { resolveCursorAssistantMessageContent } from "../stream-json/cursor-stream-event-mapper.js";
import type { CursorSessionState } from "../cursor-session-state.js";
import type { CanonicalLiveEventRouting as CursorCanonicalEventRouting } from "../../canonical-live-event-publisher.js";

/** Supplies provider-owned session operations to the turn executor. */
export interface CursorTurnExecutorDeps {
  effect?: { runner: BoundaryRunner<never>; scope: Scope.Scope };
  settings: CursorProviderPorts["settings"];
  skills: CursorProviderPorts["skills"];
  publishEvent: (entry: CursorSessionState, event: AgentEvent) => void;
  bindTurnRouting: (entry: CursorSessionState, routing: CursorCanonicalEventRouting) => void;
  openLogicalSession: (entry: CursorSessionState, resume: boolean) => Promise<boolean>;
  applyModel: (entry: CursorSessionState, model: string) => Promise<void>;
  replaceAfterTransientFailure: (entry: CursorSessionState) => Promise<CursorSessionState | undefined>;
}

/** Describes one serialized Cursor ACP turn. */
export interface CursorTurnExecutorOptions {
  message: string;
  model: string;
  resume: boolean;
  attachments?: AttachmentMeta[];
  mentions?: readonly MessageMention[];
  turnId: string;
  turnExecutionId: string;
  deliveryAttempt: number;
}

type CursorProviderConfig =
  ReturnType<CursorProviderPorts["settings"]["get"]>["provider"]["cursor"];
type CursorPromptResponse = Awaited<ReturnType<ClientSideConnection["prompt"]>>;
type CursorPromptBlocks = ReturnType<typeof buildCursorAcpPromptBlocks>;
type CursorTurnEventEmitter = (event: AgentEvent) => void;

interface CursorTurnExecutionState {
  currentEntry: CursorSessionState;
  promptMessage: string;
  promptAttachments: AttachmentMeta[] | undefined;
  originalUserMessage: string;
  originalAttachments: AttachmentMeta[] | undefined;
  isContinueRetry: boolean;
  instructionMarkdown: string | undefined;
  instructionMarkdownReady: boolean;
  pendingRetry: CursorPendingRetry | undefined;
}

/**
 * A retry decided after a failed prompt. It is announced at the top of the next
 * attempt because only then does the replacement entry have routing bound.
 */
interface CursorPendingRetry {
  error: unknown;
  attempt: number;
  maxRetries: number;
  delayMs: number | undefined;
  reason: "rate_limit" | "connection_closed" | "transient_failure";
  errorStatus: number | undefined;
}

interface CursorPromptAttempt {
  blocks: CursorPromptBlocks;
  mcodeInstructionsIncluded: boolean;
}

/** Executes one Cursor turn while preserving retry and sticky-instruction state. */
export class CursorTurnExecutor {
  constructor(private readonly deps: CursorTurnExecutorDeps) {}

  /** Runs a turn and emits its terminal events. */
  async run(entry: CursorSessionState, opts: CursorTurnExecutorOptions): Promise<void> {
    const { model, resume, attachments, turnId, turnExecutionId, deliveryAttempt } = opts;
    const message = rewriteCursorCommandMentionsAsLinks(opts.message, opts.mentions);
    const cursorCfg = this.deps.settings.get().provider.cursor;
    const execution: CursorTurnExecutionState = {
      currentEntry: entry,
      promptMessage: message,
      promptAttachments: attachments,
      originalUserMessage: message,
      originalAttachments: attachments,
      isContinueRetry: false,
      instructionMarkdown: undefined,
      instructionMarkdownReady: false,
      pendingRetry: undefined,
    };
    const emitTurnEvent = (event: AgentEvent): void => {
      this.deps.publishEvent(execution.currentEntry, { ...event, turnExecutionId });
    };
    const turn = Effect.suspend(() => {
      this.incrementCursorPromptOrdinal(execution.currentEntry, cursorCfg);
      return this.promptWithTransientRetry(
        execution,
        cursorCfg,
        model,
        resume,
        turnId,
        turnExecutionId,
        deliveryAttempt,
      ).pipe(
        // A throw while emitting success still reports a failed turn, as the try/catch did.
        Effect.flatMap((response) => Effect.try({
          try: () => this.emitSuccessfulTurn(execution.currentEntry, response, turnExecutionId, emitTurnEvent),
          catch: (error) => error,
        })),
        Effect.catch((error) => Effect.sync(() => this.emitFailedTurn(error, execution.currentEntry, cursorCfg, turnExecutionId, emitTurnEvent))),
      );
    }).pipe(
      Effect.onInterrupt(() => Effect.sync(() => this.emitFailedTurn(
        new Error(ACP_CONNECTION_CLOSED_MESSAGE), execution.currentEntry, cursorCfg, turnExecutionId, emitTurnEvent,
      ))),
      Effect.ensuring(Effect.sync(() => this.resetTurnState(execution.currentEntry))),
      Effect.scoped,
    );
    // The facade settled closed ACP turns normally before cancellation became scoped.
    await new Promise<void>((resolve, reject) => {
      (this.deps.effect?.runner.start ?? startBoundary)(Effect.withFiber((fiber) => {
        if (this.deps.effect) Fiber.runIn(fiber, this.deps.effect.scope);
        return turn;
      }).pipe(Effect.onExit((exit) => Effect.sync(() => {
        if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) resolve();
        else reject(Cause.squash(exit.cause));
      }))));
    });
  }

  private incrementCursorPromptOrdinal(
    entry: CursorSessionState,
    cursorCfg: CursorProviderConfig,
  ): void {
    entry.cursorPromptOrdinal += 1;
    if (
      !cursorCfg.alwaysSendFullInstructions && this.shouldResetStickyInstructions(entry, cursorCfg)
    ) {
      entry.stickyHeavyInstructionsSent = false;
    }
  }

  private shouldResetStickyInstructions(
    entry: CursorSessionState,
    cursorCfg: CursorProviderConfig,
  ): boolean {
    return (
      cursorCfg.fullPreambleEveryNTurns > 0 &&
      entry.cursorPromptOrdinal % cursorCfg.fullPreambleEveryNTurns === 0
    );
  }

  private promptWithTransientRetry(
    execution: CursorTurnExecutionState,
    cursorCfg: CursorProviderConfig,
    model: string,
    resume: boolean,
    turnId: string,
    turnExecutionId: string,
    deliveryAttempt: number,
  ): Effect.Effect<CursorPromptResponse, unknown> {
    return Effect.gen({ self: this }, function* () {
      const maxAttempts = cursorCfg.retryTransientFailuresOnce ? 2 : 1;
      let attempt = 0;
      for (;;) {
        this.bindActiveTurnState(execution.currentEntry, {
          threadId: execution.currentEntry.threadId,
          turnId,
          executionId: turnExecutionId,
          deliveryAttempt,
        }, attempt === 0);
        yield* this.announcePendingRetry(execution, turnExecutionId);
        yield* Effect.tryPromise({
          try: () => this.deps.openLogicalSession(execution.currentEntry, resume),
          catch: (error) => error,
        });
        yield* Effect.tryPromise({
          try: () => this.deps.applyModel(execution.currentEntry, model),
          catch: (error) => error,
        });
        execution.currentEntry.stderrTailLines.length = 0;
        const promptAttempt = yield* Effect.tryPromise({
          try: () => this.buildPromptAttempt(execution, cursorCfg),
          catch: (error) => error,
        });
        attempt += 1;
        const response = yield* Effect.result(Effect.tryPromise({
          try: () => execution.currentEntry.acpRuntime.prompt<CursorPromptResponse>({
            sessionId: execution.currentEntry.acpSessionId,
            prompt: promptAttempt.blocks,
          }),
          catch: (error) => error,
        }));
        if (Result.isSuccess(response)) {
          this.markMcodeRuntimeInstructionsSent(execution.currentEntry, promptAttempt);
          return response.success;
        }
        yield* Effect.tryPromise({
          try: () => this.retryPromptAfterFailure(response.failure, execution, cursorCfg, attempt, maxAttempts),
          catch: (error) => error,
        });
      }
    });
  }

  private announcePendingRetry(
    execution: CursorTurnExecutionState,
    turnExecutionId: string,
  ): Effect.Effect<void, unknown> {
    return Effect.gen({ self: this }, function* () {
      const retry = execution.pendingRetry;
      if (!retry) return;
      execution.pendingRetry = undefined;
      const entry = execution.currentEntry;
      this.deps.publishEvent(entry, {
        type: AgentEventType.ApiRetry,
        threadId: entry.threadId,
        reason: retry.reason,
        attempt: retry.attempt,
        maxRetries: retry.maxRetries,
        ...(retry.delayMs === undefined ? {} : { delayMs: retry.delayMs }),
        ...(retry.errorStatus === undefined ? {} : { errorStatus: retry.errorStatus }),
        turnExecutionId,
      } satisfies AgentEvent);
      if (retry.delayMs !== undefined) {
        yield* interruptibleDelayEffect(retry.delayMs, () => entry.pendingUserStopAbort);
      }
      if (entry.pendingUserStopAbort) return yield* Effect.fail(retry.error);
    });
  }

  private bindActiveTurnState(
    entry: CursorSessionState,
    routing: CursorCanonicalEventRouting,
    preserveOpeningState: boolean,
  ): void {
    if (!preserveOpeningState || !entry.activeTurnState) {
      entry.activeTurnState = createCursorAcpTurnState();
    }
    this.deps.bindTurnRouting(entry, routing);
  }

  private async buildPromptAttempt(
    execution: CursorTurnExecutionState,
    cursorCfg: CursorProviderConfig,
  ): Promise<CursorPromptAttempt> {
    if (execution.isContinueRetry) {
      return this.buildContinuePromptAttempt(execution);
    }
    const instructionMarkdown = await this.resolvePromptInstructionMarkdown(execution, cursorCfg);
    return {
      blocks: buildCursorAcpPromptBlocks(
        execution.promptMessage,
        execution.promptAttachments,
        instructionMarkdown,
      ),
      mcodeInstructionsIncluded: Boolean(
        !execution.currentEntry.mcodeRuntimeInstructionsSent &&
          execution.currentEntry.mcodeRuntimeInstructions &&
          instructionMarkdown?.includes(execution.currentEntry.mcodeRuntimeInstructions),
      ),
    };
  }

  private buildContinuePromptAttempt(execution: CursorTurnExecutionState): CursorPromptAttempt {
    const continuationInstructions = execution.currentEntry.mcodeRuntimeInstructionsSent
      ? undefined
      : execution.currentEntry.mcodeRuntimeInstructions;
    return {
      blocks: buildCursorAcpPromptBlocks(
        execution.promptMessage,
        execution.promptAttachments,
        continuationInstructions,
      ),
      mcodeInstructionsIncluded: Boolean(continuationInstructions),
    };
  }

  private async resolvePromptInstructionMarkdown(
    execution: CursorTurnExecutionState,
    cursorCfg: CursorProviderConfig,
  ): Promise<string | undefined> {
    if (!execution.instructionMarkdownReady) {
      execution.instructionMarkdown = await this.resolveInitialInstructionMarkdown(
        execution.currentEntry,
        cursorCfg,
      );
      execution.instructionMarkdownReady = true;
      const mcode = appendCursorMcodeInstructions(
        execution.instructionMarkdown,
        execution.currentEntry.mcodeRuntimeInstructions,
        execution.currentEntry.mcodeRuntimeInstructionsSent,
      );
      execution.instructionMarkdown = mcode.instructionMarkdown;
    }
    return execution.instructionMarkdown;
  }

  private async resolveInitialInstructionMarkdown(
    entry: CursorSessionState,
    cursorCfg: CursorProviderConfig,
  ): Promise<string | undefined> {
    const guidance = buildCursorAgentGuidanceMarkdown(entry.cwd);
    const skillsBlock = formatCursorSkillsAndCommandsForPrompt(
      await this.deps.skills.list(entry.cwd, "cursor"),
    );
    const instructionParts = [guidance, skillsBlock].filter(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
    const combined = instructionParts.length > 0 ? instructionParts.join("\n\n---\n\n") : undefined;
    if (cursorCfg.alwaysSendFullInstructions) return combined ?? readCursorUserInstructions();
    const { instructionMarkdown, markHeavyCommitted } = resolveCursorStickyInstructionBlob({
      combinedGuidanceAndSkillsMarkdown: combined,
      readFallbackAgents: readCursorUserInstructions,
      stickyHeavyCommitted: entry.stickyHeavyInstructionsSent,
    });
    if (markHeavyCommitted) entry.stickyHeavyInstructionsSent = true;
    return instructionMarkdown;
  }

  private markMcodeRuntimeInstructionsSent(
    entry: CursorSessionState,
    promptAttempt: CursorPromptAttempt,
  ): void {
    if (promptAttempt.mcodeInstructionsIncluded) entry.mcodeRuntimeInstructionsSent = true;
  }

  private async retryPromptAfterFailure(
    error: unknown,
    execution: CursorTurnExecutionState,
    cursorCfg: CursorProviderConfig,
    attempt: number,
    maxAttempts: number,
  ): Promise<void> {
    const errorMessage = cursorSessionRecoveryErrorMessage(error);
    this.throwIfUserStopRequested(execution.currentEntry, error);
    this.throwIfPromptIsNotRetryable(error, errorMessage, cursorCfg, attempt, maxAttempts);
    const retryOnNewConnection = await this.deps.replaceAfterTransientFailure(
      execution.currentEntry,
    );
    if (!retryOnNewConnection) throw error;
    execution.currentEntry = retryOnNewConnection;
    const retry = { error, attempt, maxRetries: maxAttempts - 1, errorStatus: cursorHttpStatus(errorMessage) };
    if (looksLikeAcpConnectionClosed(errorMessage)) {
      this.prepareDisconnectRetry(execution);
      execution.pendingRetry = { ...retry, reason: "connection_closed", delayMs: undefined };
      return;
    }
    if (looksLikeCursorRateLimit(errorMessage)) {
      const delayMs = this.rateLimitBackoffMs(execution.currentEntry, cursorCfg, attempt, errorMessage);
      execution.pendingRetry = { ...retry, reason: "rate_limit", delayMs };
      return;
    }
    logger.warn("Cursor ACP prompt retry after transient CLI failure", {
      threadId: execution.currentEntry.threadId,
      attempt,
      error: errorMessage,
    });
    execution.pendingRetry = { ...retry, reason: "transient_failure", delayMs: undefined };
  }

  private throwIfUserStopRequested(entry: CursorSessionState, error: unknown): void {
    // A retry after Stop could restart work that the user explicitly cancelled.
    if (entry.pendingUserStopAbort) throw error;
  }

  private throwIfPromptIsNotRetryable(
    error: unknown,
    errorMessage: string,
    cursorCfg: CursorProviderConfig,
    attempt: number,
    maxAttempts: number,
  ): void {
    if (attempt >= maxAttempts) throw error;
    if (!cursorCfg.retryTransientFailuresOnce) throw error;
    if (!isLikelyTransientCursorPromptFailure(errorMessage)) throw error;
  }

  private prepareDisconnectRetry(execution: CursorTurnExecutionState): void {
    execution.promptMessage = buildCursorAcpContinueAfterDisconnectPrompt(execution.originalUserMessage);
    execution.promptAttachments = execution.originalAttachments;
    execution.isContinueRetry = true;
  }

  private rateLimitBackoffMs(
    entry: CursorSessionState,
    cursorCfg: CursorProviderConfig,
    attempt: number,
    errorMessage: string,
  ): number {
    const backoffMs = computeCursorRateLimitBackoffMs(cursorCfg.rateLimitRetryBackoffMs);
    logger.warn("Cursor ACP prompt rate-limited; backing off before one retry", {
      threadId: entry.threadId,
      attempt,
      backoffMs,
      error: errorMessage,
    });
    return backoffMs;
  }

  private emitSuccessfulTurn(
    entry: CursorSessionState,
    promptResponse: CursorPromptResponse,
    turnExecutionId: string,
    emitTurnEvent: CursorTurnEventEmitter,
  ): void {
    const accumulator = entry.activeTurnState!.accumulator;
    const notice = promptResponse.stopReason === "end_turn"
      ? classifyCursorEndTurnNotice(accumulator.assistantText)
      : undefined;
    if (notice) {
      this.emitEndTurnNotice(entry, notice, turnExecutionId, emitTurnEvent);
      return;
    }
    const text = resolveCursorAssistantMessageContent(accumulator);
    this.emitMessageIfPresent(entry, text, emitTurnEvent);
    const usage = promptResponse.usage;
    emitTurnEvent({
      type: AgentEventType.TurnComplete,
      threadId: entry.threadId,
      reason: promptResponse.stopReason,
      costUsd: null,
      tokensIn: usage?.inputTokens ?? 0,
      tokensOut: usage?.outputTokens ?? 0,
      providerId: "cursor",
    } satisfies AgentEvent);
    emitTurnEvent({
      type: AgentEventType.Ended,
      threadId: entry.threadId,
      turnExecutionId,
    } satisfies AgentEvent);
  }

  /** Settles an `end_turn` that closed on Cursor's account notice as errored, not completed. */
  private emitEndTurnNotice(
    entry: CursorSessionState,
    notice: CursorEndTurnNotice,
    turnExecutionId: string,
    emitTurnEvent: CursorTurnEventEmitter,
  ): void {
    logger.warn("Cursor turn ended on an account notice", {
      threadId: entry.threadId,
      acpSessionId: entry.acpSessionId,
      failure: notice.failure,
    });
    this.emitMessageIfPresent(entry, notice.reply, emitTurnEvent);
    emitTurnEvent({
      type: AgentEventType.Error,
      threadId: entry.threadId,
      error: notice.notice,
      failure: notice.failure,
    } satisfies AgentEvent);
    emitTurnEvent({
      type: AgentEventType.Ended,
      threadId: entry.threadId,
      turnExecutionId,
    } satisfies AgentEvent);
  }

  private emitFailedTurn(
    error: unknown,
    entry: CursorSessionState,
    cursorCfg: CursorProviderConfig,
    turnExecutionId: string,
    emitTurnEvent: CursorTurnEventEmitter,
  ): void {
    const errorMessage = cursorSessionRecoveryErrorMessage(error);
    const userStopped = shouldSuppressCursorPromptError(errorMessage, {
      pendingUserStopAbort: entry.pendingUserStopAbort,
    });
    const stderrTail = this.resolveStderrTail(entry, cursorCfg);
    const partialReply = entry.activeTurnState
      ? resolveCursorAssistantMessageContent(entry.activeTurnState.accumulator).trim()
      : "";
    this.emitMessageIfPresent(entry, partialReply, emitTurnEvent);
    if (userStopped) {
      this.logStoppedTurn(entry, errorMessage);
    } else {
      this.emitPromptFailure(entry, cursorCfg, error, stderrTail, emitTurnEvent);
    }
    emitTurnEvent({
      type: AgentEventType.Ended,
      threadId: entry.threadId,
      turnExecutionId,
    } satisfies AgentEvent);
  }

  private resolveStderrTail(
    entry: CursorSessionState,
    cursorCfg: CursorProviderConfig,
  ): string[] | undefined {
    if (!cursorCfg.verboseFailureLogs || entry.stderrTailLines.length === 0) return undefined;
    return entry.stderrTailLines.slice(-16);
  }

  private emitPromptFailure(
    entry: CursorSessionState,
    cursorCfg: CursorProviderConfig,
    error: unknown,
    stderrTail: string[] | undefined,
    emitTurnEvent: CursorTurnEventEmitter,
  ): void {
    const errorMessage = cursorSessionRecoveryErrorMessage(error);
    logger.error("Cursor ACP prompt failed", {
      threadId: entry.threadId,
      stickyHeavyCommitted: entry.stickyHeavyInstructionsSent,
      promptOrdinal: entry.cursorPromptOrdinal,
      acpSessionId: entry.acpSessionId,
      verboseFailureLogs: cursorCfg.verboseFailureLogs,
      childPid: entry.child.pid,
      childExitCode: entry.child.exitCode,
      childSignalCode: entry.child.signalCode,
      stderrTail,
      error: errorMessage,
    });
    emitTurnEvent({
      type: AgentEventType.Error,
      threadId: entry.threadId,
      error: errorMessage,
      failure: classifyCursorFailure(error),
    } satisfies AgentEvent);
  }

  private logStoppedTurn(entry: CursorSessionState, errorMessage: string): void {
    logger.info("Cursor prompt ended after Stop (expected disconnect)", {
      threadId: entry.threadId,
      errorSample: errorMessage.slice(0, 200),
    });
  }

  private emitMessageIfPresent(
    entry: CursorSessionState,
    content: string,
    emitTurnEvent: CursorTurnEventEmitter,
  ): void {
    if (content.length > 0) {
      emitTurnEvent({
        type: AgentEventType.Message,
        threadId: entry.threadId,
        content,
        tokens: null,
      } satisfies AgentEvent);
    }
  }

  private resetTurnState(entry: CursorSessionState): void {
    entry.activeTurnState = null;
    entry.replayTurnState = null;
    entry.pendingUserStopAbort = false;
  }
}

/** Appends Mcode guidance once per successfully reloaded logical session. */
export function appendCursorMcodeInstructions(
  instructionMarkdown: string | undefined,
  runtimeInstructions: string,
  sent: boolean,
): { instructionMarkdown: string | undefined; included: boolean } {
  if (sent || !runtimeInstructions.trim()) return { instructionMarkdown, included: false };
  if (instructionMarkdown?.includes(runtimeInstructions)) return { instructionMarkdown, included: true };
  return {
    instructionMarkdown: [instructionMarkdown, runtimeInstructions]
      .filter((value): value is string => Boolean(value && value.trim()))
      .join("\n\n"),
    included: true,
  };
}
