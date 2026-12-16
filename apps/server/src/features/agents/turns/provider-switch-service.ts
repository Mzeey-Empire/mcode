import { inject, injectable } from "tsyringe";
import { Effect, Result } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { type CanonicalAgentEventEnvelope } from "@mcode/contracts/compat/agent-model";
import { type ProviderId } from "@mcode/contracts/providers/interfaces";
import { type ProviderModelInfo } from "@mcode/contracts/providers/models";
import { type Thread } from "@mcode/contracts/models/thread";
import { ProviderTurnError, SESSION_RESUME_UNAVAILABLE_CODE, type NativeAgentProvider } from "@mcode/providers";
import { NativeProviderRegistry } from "../../providers/composition/provider-resources.js";
import { logger, newHandoffUlid } from "@mcode/shared";
import { broadcast } from "../../../application/transport/push.js";
import { HandoffStorage } from "../../handoff/persistence/handoff-storage.js";
import {
  HandoffBudgetExhaustedError,
  loadHandoffMessages,
  planSwitchHandoff,
  targetInputCharacterCap,
} from "../../handoff/v2/index.js";
import type { SwitchHandoffPlan } from "../../handoff/v2/index.js";
import { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import { PersistenceScope } from "../../../runtime/persistence/persistence-scope.js";
import { repositoryWriteEffect } from "../../../runtime/persistence/sqlite/repository-write-effect.js";
import { AgentResources } from "../composition/agent-resources.js";
import { ThreadProviderSessionRepo } from "../../thread-control/persistence/thread-provider-session-repo.js";
import type { ResolvedProviderSession } from "../../thread-control/persistence/thread-provider-session-repo.js";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { subscribeCommittedCanonicalEvents } from "../canonical/committed-canonical-events.js";
import { CanonicalAcceptedProgress } from "../canonical/canonical-accepted-progress.js";
import { MessageRepo } from "../conversation/persistence/message-repo.js";
import { TurnRecoveryService } from "../recovery/turn-recovery-service.js";
import { sendAdmittedTurn } from "../transport/turn-message-dispatch.js";
import { ToolCallRecordRepo } from "../tools/persistence/tool-call-record-repo.js";
import { reconcileSwitchOptions, type DroppedOption } from "./provider-switch-options.js";
import type { RuntimeReleaseCause, SendMessageCommand } from "./turn-admission-dispatch-coordinator.js";
import { turnConversationWriteOperations } from "./turn-conversation-write-operations.js";

type SwitchProvider = NativeAgentProvider<{ readonly _tag: string; readonly cause: unknown }>;

/** Settings a switching send writes to the thread once the target accepts the turn. */
export type ProviderSwitchSettings = Parameters<ThreadRepo["updateSettings"]>[1] & { readonly model: string };

/** What a switch decided about its history and target session. */
export interface PlannedSwitch {
  readonly handoff: SwitchHandoffPlan;
  /** The target's native session to continue, or null when it starts a fresh one. */
  readonly resumeSessionId: string | null;
  /** A session recorded for the target before this switch that the switch will not continue. */
  readonly staleSessionId: string | null;
  readonly dropped: readonly DroppedOption[];
  /** Set when the history cannot fit the target; the turn is refused and the user's message stays whole. */
  readonly refusal: Error | null;
}

interface ArmedSwitch {
  readonly turnId: string;
  readonly settings: ProviderSwitchSettings;
  readonly markerSequence: number | undefined;
  accepted: boolean;
  resumeUnavailable: boolean;
  committing: Promise<void> | null;
  /** Settles when the turn's terminal event commits, which can land after the runtime is released. */
  readonly terminal: Promise<void>;
  readonly settleTerminal: () => void;
  unsubscribe: () => void;
}

/**
 * One send that changes the thread's provider. The thread keeps its provider, model and session until the
 * target accepts the turn, so a target that fails first leaves the thread exactly as it was.
 */
export interface ProviderSwitchTicket {
  readonly fromProvider: ProviderId;
  readonly toProvider: ProviderId;
  /** The command to admit: the caller's, with options the target cannot honour removed once planned. */
  command: SendMessageCommand;
  plan: PlannedSwitch | null;
  armed: ArmedSwitch | null;
}

/** A write that fails once is usually a busy database; a second failure is not worth blocking the turn for. */
const COMMIT_ATTEMPTS = 2;

const FALLBACK_SELECTION_KEYS = [
  "model", "permissionMode", "reasoningLevel", "provider", "interactionMode", "orchestrationMode",
  "thinking", "fastMode", "devinMode",
] as const satisfies readonly (keyof SendMessageCommand)[];

/** Runs the provider-neutral part of a cross-provider switch: handoff, target session, and commit on acceptance. */
@injectable()
export class ProviderSwitchService {
  private dispatch: ((command: SendMessageCommand) => Promise<void>) | undefined;
  /** The armed switch per thread; a thread runs one turn at a time, so an older arm is stale. */
  private readonly armedByThread = new Map<string, ProviderSwitchTicket>();

  constructor(
    @inject(ThreadRepo) private readonly threads: ThreadRepo,
    @inject(ThreadProviderSessionRepo) private readonly sessions: ThreadProviderSessionRepo,
    @inject(MessageRepo) private readonly messages: MessageRepo,
    @inject(ToolCallRecordRepo) private readonly toolCalls: ToolCallRecordRepo,
    @inject(HandoffStorage) private readonly storage: HandoffStorage,
    @inject(NativeProviderRegistry.key) private readonly providers: typeof NativeProviderRegistry.Service,
    @inject(TurnRecoveryService) private readonly recovery: Pick<TurnRecoveryService, "retryErroredTurn">,
    @inject(ApplicationDatabaseWriter) private readonly writer: Pick<ApplicationDatabaseWriter, "execute">,
    @inject(CanonicalAcceptedProgress, { isOptional: true }) private readonly progress?: CanonicalAcceptedProgress,
    @inject(AgentResources.key, { isOptional: true }) private readonly resources: typeof AgentResources.Service = AgentResources.make(),
    @inject("EffectRunner", { isOptional: true }) private readonly runner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
    @inject(PersistenceScope, { isOptional: true }) private readonly persistence: PersistenceScope = new PersistenceScope(),
  ) {}

  /** Bind the runtime's send, used to start the fresh attempt after a resume fails. */
  bindDispatch(dispatch: (command: SendMessageCommand) => Promise<void>): void {
    this.dispatch = dispatch;
  }

  /**
   * Return a ticket when the command asks for a provider other than the thread's, else null. The ticket's
   * command also reports runtime release back to the service.
   */
  open(command: SendMessageCommand, currentProvider: string | null): ProviderSwitchTicket | null {
    const target = command.provider;
    if (!target || command.providerOriginated || !currentProvider || target === currentProvider) return null;
    const ticket: ProviderSwitchTicket = {
      fromProvider: currentProvider as ProviderId,
      toProvider: target,
      command,
      plan: null,
      armed: null,
    };
    ticket.command = {
      ...command,
      onRuntimeReleased: (cause) => {
        command.onRuntimeReleased?.(cause);
        this.release(ticket, cause);
      },
    };
    return ticket;
  }

  /**
   * Choose the target session and build the handoff. Runs once the thread is reserved so the history
   * read includes the previous turn's final rows.
   */
  async plan(ticket: ProviderSwitchTicket, input: { thread: Thread; throughSequence: number }): Promise<void> {
    const { thread, throughSequence } = input;
    const target = this.providers.resolve(ticket.toProvider);
    const row = this.sessions.find(thread.id, ticket.toProvider);
    const resume = this.resumeCandidate(ticket, thread.id, target);
    const reconciled = await this.runner.run(reconcileCommand(ticket.command, ticket.toProvider, target));
    const rows = loadHandoffMessages({ messageRepo: this.messages, toolCallRecordRepo: this.toolCalls, threadId: thread.id });
    const outcome = this.tryPlan(ticket, thread, rows, throughSequence, resume?.lastSeenSequence ?? null);
    const plan = settledPlan({ ticket, outcome, resume, staleSessionId: row?.sessionId ?? null, dropped: reconciled.dropped, throughSequence });
    ticket.plan = plan;
    // A delta continues the target's session or fails; only a fresh session may start from nothing.
    ticket.command = { ...reconciled.command, ...(plan.resumeSessionId ? { resumeRequired: true } : { forceFreshSession: true }) };
  }

  private resumeCandidate(ticket: ProviderSwitchTicket, threadId: string, target: SwitchProvider): ResolvedProviderSession | null {
    if (ticket.command.forceFreshSession === true || !supportsSessionResume(target)) return null;
    return this.sessions.resolve(threadId, ticket.toProvider);
  }

  private tryPlan(
    ticket: ProviderSwitchTicket,
    thread: Thread,
    rows: ReturnType<typeof loadHandoffMessages>,
    throughSequence: number,
    resumeWatermark: number | null,
  ): SwitchHandoffPlan | Error {
    const command = ticket.command;
    try {
      return planSwitchHandoff({
        threadId: thread.id,
        fromProvider: ticket.fromProvider,
        toProvider: ticket.toProvider,
        rows,
        throughSequence,
        resumeWatermark,
        contextWindow: thread.context_window ?? null,
        inputCharacterCap: targetInputCharacterCap(this.providers.resolve(ticket.toProvider)),
        userText: command.content,
        attachments: attachmentKinds(command),
      });
    } catch (error) {
      if (!(error instanceof HandoffBudgetExhaustedError)) throw error;
      return new ProviderTurnError(
        `Switching to ${ticket.toProvider} needs more context than its window allows. ${error.message}`,
        { kind: "fatal", code: error.code },
        { cause: error },
      );
    }
  }

  /**
   * Start watching the turn. The first provider frame commits the switch; a turn that ends without one
   * leaves the thread untouched.
   */
  arm(ticket: ProviderSwitchTicket, input: { threadId: string; turnId: string; settings: ProviderSwitchSettings }): void {
    this.armedByThread.get(input.threadId)?.armed?.unsubscribe();
    const markerSequence = this.progress?.reserveProviderSwitchMarker(input.threadId,
      this.messages.getLatestSequenceIncludingInternal(input.threadId) + 1);
    let settleTerminal: () => void = () => undefined;
    const terminal = new Promise<void>((resolve) => { settleTerminal = resolve; });
    const armed: ArmedSwitch = {
      turnId: input.turnId,
      settings: input.settings,
      markerSequence,
      accepted: false,
      resumeUnavailable: false,
      committing: null,
      terminal,
      settleTerminal,
      unsubscribe: () => undefined,
    };
    ticket.armed = armed;
    this.armedByThread.set(input.threadId, ticket);
    armed.unsubscribe = this.resources.start(this.runner, Effect.scoped(Effect.gen({ self: this }, function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => subscribeCommittedCanonicalEvents((events) => this.observe(ticket, input.threadId, armed, events))),
        (unsubscribe) => Effect.sync(() => {
          unsubscribe();
          if (this.armedByThread.get(input.threadId) === ticket) this.armedByThread.delete(input.threadId);
        }),
      );
      yield* Effect.never;
    })));
  }

  /** Stop watching a ticket whose admission failed before the runtime took it over. */
  discard(ticket: ProviderSwitchTicket): void {
    ticket.armed?.unsubscribe();
    ticket.armed = null;
    const threadId = ticket.command.threadId;
    if (this.armedByThread.get(threadId) === ticket) this.armedByThread.delete(threadId);
  }

  private observe(
    ticket: ProviderSwitchTicket,
    threadId: string,
    armed: ArmedSwitch,
    events: readonly CanonicalAgentEventEnvelope[],
  ): void {
    for (const event of events) {
      if (event.routing.turnId !== armed.turnId) continue;
      const payload = event.payload;
      if (payload.type === "turn.provider-started" && !armed.accepted) {
        armed.accepted = true;
        armed.committing = this.commit(ticket, threadId, armed);
      }
      if (payload.type === "turn.errored" && payload.failure?.code === SESSION_RESUME_UNAVAILABLE_CODE) {
        armed.resumeUnavailable = true;
      }
      if (isTerminal(payload.type)) {
        armed.settleTerminal();
        if (armed.accepted) armed.unsubscribe();
      }
    }
  }

  private async commit(ticket: ProviderSwitchTicket, threadId: string, armed: ArmedSwitch): Promise<void> {
    const result = await this.persistence.run(Effect.result(Effect.gen({ self: this }, function* () {
      const plan = ticket.plan;
      if (!plan) return;
      const handoffId = newHandoffUlid();
      if (!(yield* this.saveSwitch(ticket, threadId, armed, plan, handoffId))) return;
      yield* Effect.tryPromise({ try: () => this.writeAudit(ticket, threadId, plan, handoffId), catch: (error) => error });
    })));
    if (Result.isFailure(result)) throw result.failure;
  }

  /** Save the accepted switch, retrying once; a switch that still cannot be saved is reported in the timeline. */
  private saveSwitch(ticket: ProviderSwitchTicket, threadId: string, armed: ArmedSwitch, plan: PlannedSwitch, handoffId: string) {
    return Effect.gen({ self: this }, function* () {
      for (let attempt = 1; attempt <= COMMIT_ATTEMPTS; attempt += 1) {
        // Preserve the repository instance call used by the facade's write-failure tests.
        const saved = yield* Effect.result(repositoryWriteEffect("thread.commitProviderSwitch", () =>
          this.threads.commitProviderSwitch(threadId, { ...armed.settings, provider: ticket.toProvider },
            plan.staleSessionId, ticket.fromProvider, handoffId, armed.markerSequence)));
        if (Result.isFailure(saved)) {
          const error = saved.failure.cause;
          logger.error("Provider switch accepted by the target but not saved", {
            threadId, toProvider: ticket.toProvider, attempt, error: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
        const result = saved.success;
        broadcast("thread.providerSwitched", { threadId, provider: ticket.toProvider, model: armed.settings.model, ...result });
        broadcast("thread.modelUpdated", { threadId, model: armed.settings.model, provider: ticket.toProvider });
        return true;
      }
      yield* Effect.tryPromise({ try: () => this.reportUnsavedSwitch(threadId, ticket.toProvider), catch: (error) => error });
      return false;
    });
  }

  /**
   * The target is already running the turn but the thread still names the old provider. The next send
   * from the composer switches again and replays the history, so this tells the user why the header lags.
   */
  private async reportUnsavedSwitch(threadId: string, toProvider: ProviderId): Promise<void> {
    try {
      await this.writer.execute(turnConversationWriteOperations.systemNotice, {
        threadId,
        content: `This turn is running on ${toProvider}, but the switch to it was not saved. Send again to finish switching.`,
        notice: { kind: "warning", presentation: "timeline", scope: "turn" },
      });
    } catch (error) {
      logger.error("Provider switch failure notice was not written", {
        threadId, error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async writeAudit(ticket: ProviderSwitchTicket, threadId: string, plan: PlannedSwitch, handoffId: string): Promise<void> {
    try {
      await this.storage.writeHandoffAudit(threadId, handoffId, {
        kind: "switch",
        fromProvider: ticket.fromProvider,
        toProvider: ticket.toProvider,
        coveredSequences: plan.handoff.selection.selectedSequences,
        omittedSequences: plan.handoff.selection.omittedSequences,
        budgetBytes: plan.handoff.selection.budgetBytes,
        droppedOptions: plan.dropped,
        history: plan.handoff.selection.text,
      });
    } catch (error) {
      // The audit copy is a record of what was sent; losing it must not undo a switch the target accepted.
      logger.error("Provider switch audit was not written", {
        threadId, error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** The runtime freed the thread: settle the switch, and retry on a fresh session if the resume failed. */
  private release(ticket: ProviderSwitchTicket, cause?: RuntimeReleaseCause): void {
    if (cause === "admission-failed") return this.discard(ticket);
    const armed = ticket.armed;
    if (!armed) return;
    this.resources.start(this.runner, Effect.gen({ self: this }, function* () {
      yield* Effect.tryPromise({ try: () => Promise.resolve(armed.committing), catch: (error) => error });
      // Release can fire before the terminal event commits; the resume verdict rides on that event.
      if (!armed.accepted) yield* Effect.promise(() => armed.terminal);
      if (armed.accepted || !armed.resumeUnavailable || ticket.plan?.resumeSessionId == null) return;
      yield* Effect.tryPromise({ try: () => this.retryFresh(ticket, armed), catch: (error) => error });
    }).pipe(Effect.ensuring(Effect.sync(() => {
      armed.unsubscribe();
      if (this.armedByThread.get(ticket.command.threadId) === ticket) this.armedByThread.delete(ticket.command.threadId);
    })), Effect.match({ onSuccess: () => {}, onFailure: (error) => {
      logger.error("Fresh-session retry after a failed provider resume did not start", {
        threadId: ticket.command.threadId, error: error instanceof Error ? error.message : String(error),
      });
    } })));
  }

  private async retryFresh(ticket: ProviderSwitchTicket, armed: ArmedSwitch): Promise<void> {
    const dispatch = this.dispatch;
    if (!dispatch) throw new Error("Provider switch dispatch is not bound");
    const { threadId } = ticket.command;
    const selection = pickSelection(ticket.command);
    const runtime = { sendMessage: dispatch };
    // The fresh attempt reuses the user's row: the history it replays then ends before that row, and the
    // timeline shows the message once.
    await this.recovery.retryErroredTurn({ threadId, turnId: armed.turnId }, (retry) => sendAdmittedTurn(runtime, {
      ...retry,
      ...selection,
      forceFreshSession: true,
    }), { reuseUserMessage: true });
  }
}

/** Replace only the keys that carry the composer's selection, so the recovery command keeps its own content and attachments. */
function pickSelection(command: SendMessageCommand): Partial<SendMessageCommand> {
  const selection: Partial<SendMessageCommand> = {};
  for (const key of FALLBACK_SELECTION_KEYS) {
    if (command[key] !== undefined) Object.assign(selection, { [key]: command[key] });
  }
  return selection;
}

function isTerminal(type: string): boolean {
  return type === "turn.completed" || type === "turn.errored" || type === "turn.interrupted" || type === "turn.cancelled";
}

function settledPlan(input: {
  readonly ticket: ProviderSwitchTicket;
  readonly outcome: SwitchHandoffPlan | Error;
  readonly resume: ResolvedProviderSession | null;
  readonly staleSessionId: string | null;
  readonly dropped: readonly DroppedOption[];
  readonly throughSequence: number;
}): PlannedSwitch {
  const { outcome, resume, throughSequence } = input;
  const refusal = outcome instanceof Error ? outcome : null;
  const handoff = outcome instanceof Error ? emptyHandoff(input.ticket, input.ticket.command.threadId, throughSequence) : outcome;
  const resumeSessionId = handoff.mode === "delta" ? resume?.sessionId ?? null : null;
  return {
    handoff,
    resumeSessionId,
    staleSessionId: resumeSessionId ? null : input.staleSessionId,
    dropped: input.dropped,
    refusal,
  };
}

function supportsSessionResume(provider: SwitchProvider): boolean {
  return provider.descriptor.capabilities.some((capability) => (
    capability.name === "session-resume" && capability.support === "supported"
  ));
}

function attachmentKinds(command: SendMessageCommand): { kind: "image" | "file" }[] {
  const supplied = [
    ...(command.attachments ?? []),
    ...(command.persistedUserMessage?.persistedAttachments ?? []),
    ...(command.persistedAttachmentData?.persisted ?? []),
  ].map((attachment) => ({ kind: attachment.mimeType.startsWith("image/") ? "image" as const : "file" as const }));
  const staged = (command.stagedDraftImageIds ?? []).map(() => ({ kind: "image" as const }));
  return [...supplied, ...staged];
}

function reconcileCommand(command: SendMessageCommand, toProvider: ProviderId, target: SwitchProvider) {
  return Effect.gen(function* () {
    const targetModel = yield* findModel(target, command.model);
    const { options, dropped } = reconcileSwitchOptions({
      options: {
        reasoningLevel: command.reasoningLevel,
        thinking: command.thinking,
        fastMode: command.fastMode,
        devinMode: command.devinMode,
      },
      toProvider,
      targetModel,
    });
    return {
      dropped,
      command: {
        ...command,
        reasoningLevel: options.reasoningLevel,
        thinking: options.thinking,
        fastMode: options.fastMode,
        devinMode: options.devinMode,
      } satisfies SendMessageCommand,
    };
  });
}

function findModel(provider: SwitchProvider, modelId: string | undefined): Effect.Effect<ProviderModelInfo | null> {
  if (!modelId) return Effect.succeed(null);
  return provider.listModels().pipe(
    Effect.map((models) => models.find((model) => model.id === modelId) ?? null),
    Effect.catch((failure) => {
      const error = failure.cause;
      // The catalog only refines which reasoning levels are offered; an unreachable one must not block the send.
      logger.warn("Model catalog unavailable while reconciling a provider switch", {
        provider: provider.id, error: error instanceof Error ? error.message : String(error),
      });
      return Effect.succeed(null);
    }),
  );
}

function emptyHandoff(ticket: ProviderSwitchTicket, threadId: string, throughSequence: number): SwitchHandoffPlan {
  return {
    mode: "fresh",
    preamble: "",
    selection: { text: "", selectedSequences: [], omittedSequences: [], budgetBytes: 0 },
    coverage: {
      threadId, kind: "switch", fromProvider: ticket.fromProvider, toProvider: ticket.toProvider,
      fromSequence: throughSequence + 1, toSequence: throughSequence,
    },
  };
}
