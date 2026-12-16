import { inject, injectable } from "tsyringe";
import { Effect } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { AgentFeatureResources } from "../composition/agent-feature-effects.js";
import type { AgentEvent } from "@mcode/contracts/events/agent-event";
import type { PlanCapture, ProviderId, TurnRequest } from "@mcode/contracts/providers/interfaces";
import { NativeProviderRegistry } from "../../providers/composition/provider-resources.js";
import type { ReasoningLevel } from "@mcode/contracts/models/settings";
import type { InteractionMode, PermissionMode } from "@mcode/contracts/models/enums";
import type { NativePlanQuestionBatch, PlanQuestionSettlement } from "@mcode/contracts/models/plan-questions";
import { broadcast } from "../../../application/transport/push.js";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import {
  AGENT_TURN_COMMAND_PORT,
  type AgentTurnCommandPort,
} from "../orchestration/agent-turn-command-port.js";
import { PlanExecutionState } from "./plan-execution-state.js";
import { PlanQuestionService, type PlanAnswerInput } from "./plan-question-service.js";
import { PlanRepo } from "./persistence/plan-repo.js";
import { isNativePlanQuestionId } from "@mcode/contracts/models/plan-questions";
import { ProviderIdSchema } from "@mcode/contracts/models/settings";
import type { PlanFileWriter } from "./plan-file-writer.js";
import type { CanonicalAcceptedProgress } from "../canonical/canonical-accepted-progress.js";
import type { SendMessageCommand } from "../turns/turn-admission-dispatch-coordinator.js";

/** Admission decision shared by the provider request and worker capture setup. */
export type PlanTurnClassification = NonNullable<TurnRequest["planTurn"]> | { kind: "implement" | "none" };

type NativePlanProvider = Pick<ReturnType<typeof NativeProviderRegistry.Service["resolve"]>,
  "bindPlanQuestions" | "supportsNativePlanQuestions" | "respondToPlanQuestions">;

/** Owns plan-question turns and durable plan capture materialization. */
@injectable()
export class PlanTurnService {
  private readonly executionByThread = new Map<string, PlanExecutionState>();
  private readonly nativeQuestionThreads = new Set<string>();
  private publishNativeReceipt: ((event: AgentEvent) => void) | undefined;
  private projection: { progress: Pick<CanonicalAcceptedProgress, "waitForTerminalSaves"> | undefined; files: PlanFileWriter } | undefined;

  constructor(
    @inject(ThreadRepo) private readonly threadRepo: ThreadRepo,
    @inject(NativeProviderRegistry.key) private readonly providerRegistry: { resolve(id: ProviderId): NativePlanProvider; resolveAll(): NativePlanProvider[] },
    @inject(PlanQuestionService) private readonly questions: PlanQuestionService,
    @inject(PlanRepo) private readonly planRepo: PlanRepo,
    @inject(AGENT_TURN_COMMAND_PORT) private readonly commands: AgentTurnCommandPort,
    private readonly resources: typeof AgentFeatureResources.Service = AgentFeatureResources.make(),
    private readonly runner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {}

  /** Connect plan answers and endings to the worker's terminal saves and the plan file. */
  bindPlanProjection(progress: Pick<CanonicalAcceptedProgress, "waitForTerminalSaves"> | undefined, files: PlanFileWriter): void {
    this.projection = { progress, files };
  }

  /** Install durable callbacks before an adapter can advertise native planning. */
  bindNativeQuestions(publish: (event: AgentEvent) => void): void {
    this.publishNativeReceipt = publish;
    for (const provider of this.providerRegistry.resolveAll()) {
      provider.bindPlanQuestions?.({
        requested: batch => this.runAcknowledged(Effect.gen({ self: this }, function* () {
          yield* Effect.promise(() => this.questions.createNative(batch));
          this.threadRepo.publishPlanPhase(batch.threadId);
          broadcast("plan.questions", { threadId: batch.threadId, questions: batch.questions });
        })),
        settled: (batch, status) => this.settleNativeQuestions(batch, status),
      });
    }
  }

  /** Freeze the adapter decision before classification and prompt construction. */
  prepareNativeQuestions(threadId: string, providerId: ProviderId): Promise<void> {
    return this.run(Effect.gen({ self: this }, function* () {
      this.nativeQuestionThreads.delete(threadId);
      const enabled = yield* (this.providerRegistry.resolve(providerId).supportsNativePlanQuestions?.() ?? Effect.succeed(false));
      if (enabled) this.nativeQuestionThreads.add(threadId);
      else this.nativeQuestionThreads.delete(threadId);
    }));
  }

  /** Whether this admission uses the provider's question and plan protocol. */
  usesNativeQuestions(threadId: string): boolean {
    return this.nativeQuestionThreads.has(threadId);
  }

  /** A server restart cannot recover JSON-RPC responders from persisted batches. */
  recoverNativeQuestions(): Promise<void> {
    return this.run(Effect.gen({ self: this }, function* () {
      for (const batch of this.questions.pendingNative()) yield* this.settleNativeQuestionsEffect(batch, "expired");
    }));
  }

  private settleNativeQuestions(batch: NativePlanQuestionBatch, status: PlanQuestionSettlement): Promise<void> {
    return this.runAcknowledged(this.settleNativeQuestionsEffect(batch, status));
  }

  private settleNativeQuestionsEffect(batch: NativePlanQuestionBatch, status: PlanQuestionSettlement): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const receipt = yield* Effect.promise(() => this.questions.settleNative(batch, status));
      if (!receipt) return;
      broadcast(status === "answered" ? "plan.answered" : "plan.dismissed", {
        threadId: batch.threadId, assistantMessageId: batch.requestId,
      });
      this.threadRepo.publishPlanPhase(batch.threadId);
      this.publishNativeReceipt?.({ type: "system", threadId: batch.threadId, subtype: "plan.questions.settled",
        message: receipt.content, messageId: receipt.id,
        systemNotice: { kind: "diagnostic", presentation: "timeline", scope: "turn", noticeKey: batch.requestId } });
    });
  }

  /** Refuse admission when the provider would see a stale plan file. */
  prepareTurn(threadId: string): Promise<void> {
    return this.run(Effect.gen({ self: this }, function* () {
      yield* Effect.promise(async () => this.projection?.progress?.waitForTerminalSaves(threadId));
      yield* Effect.promise(async () => this.projection?.files.write(threadId));
    }));
  }

  /** Classify only after the preceding execution releases its worker and capture state. */
  classify(command: Pick<SendMessageCommand, "threadId" | "interactionMode" | "markPlanAnswerForMessageId" | "planImplement" | "planCommentIds" | "providerOriginated" | "provider">): PlanTurnClassification {
    if (command.planImplement) return { kind: "implement" };
    if (command.providerOriginated) return { kind: "none" };
    if (command.markPlanAnswerForMessageId) return this.classifyOutput(command.threadId, "planning");
    if (command.planCommentIds?.length) return this.classifyOutput(command.threadId, "revise");
    return this.classifyByMode(command.threadId, command.interactionMode);
  }

  private classifyByMode(threadId: string, interactionMode: InteractionMode | undefined): PlanTurnClassification {
    const mode = interactionMode ?? this.threadRepo.findById(threadId)?.interaction_mode;
    if (mode !== "plan") return { kind: "none" };
    const latest = this.planRepo.getLatestForThread(threadId);
    if (latest && (latest.status === "draft" || latest.status === "ready")) return this.classifyOutput(threadId, "revise");
    if (this.usesNativeQuestions(threadId)) return this.classifyOutput(threadId, "planning");
    this.beginQuestionGeneration(threadId);
    return { kind: "questions", planFilePath: null };
  }

  private classifyOutput(threadId: string, kind: "planning" | "revise"): NonNullable<TurnRequest["planTurn"]> {
    this.beginOutputGeneration(threadId);
    return { kind, planFilePath: this.projection?.files.path(threadId) ?? null };
  }

  /** Publish durable phase changes only after the parent turn has been admitted. */
  admitted(threadId: string, classification: PlanTurnClassification): Promise<void> {
    return this.run(Effect.gen({ self: this }, function* () {
      if (classification.kind === "planning" || classification.kind === "revise") {
        yield* Effect.promise(() => this.threadRepo.updatePlanPhase(threadId, "planning"));
      } else if (classification.kind === "implement") {
        this.threadRepo.publishPlanPhase(threadId);
      } else if (classification.kind === "questions") {
        yield* this.dismissQuestionsEffect(threadId);
      }
    }));
  }

  /** Read committed notes after admission, while the running turn excludes user edits. */
  sentComments(threadId: string, ids: readonly string[]) {
    const selected = new Set(ids);
    const comments = this.planRepo.listComments(threadId).filter(comment => selected.has(comment.id));
    broadcast("plan.commentsChanged", { threadId, upserted: comments, deletedIds: [] });
    return { comments, versions: this.planRepo.listByThread(threadId) };
  }

  /** Start parsing one plan-question generation turn. */
  beginQuestionGeneration(threadId: string): void {
    this.execution(threadId).beginQuestionGeneration();
  }

  /** Start parsing one structured plan capture turn. */
  beginOutputGeneration(threadId: string): void {
    this.execution(threadId).beginOutputGeneration();
  }

  /** Return the provider prompt used to collect plan questions. */
  buildQuestionPrompt(userMessage: string): string {
    return `[PLAN MODE] You are in planning mode. Your only job right now is to identify 2-5 key architectural decisions that need user input, based solely on the user's message below.

Constraints:
- Do NOT call any tools. Do NOT read files, run commands, or explore the codebase.
- Do NOT use native ask-question or create-plan tools; Mcode renders questions from a fenced block.
- Do NOT write any prose, preamble, or commentary.
- Your entire response MUST be the single fenced plan-questions block shown below, then stop.
- After the user answers, you will receive their selections in a follow-up turn and may then plan freely.

Output format (must be valid JSON inside the fence):

\`\`\`plan-questions
[
  {
    "id": "q1",
    "category": "CATEGORY_NAME",
    "question": "Your question here?",
    "options": [
      { "id": "o1", "title": "Option Title", "description": "Brief description.", "recommended": true },
      { "id": "o2", "title": "Another Option", "description": "Brief description." }
    ]
  }
]
\`\`\`

---

${userMessage}`;
  }

  /** Return instructions that require a structured plan capture block. */
  buildPlanOutputInstructions(): string {
    return this.questions.buildPlanOutputInstructions();
  }

  /** Capture native plan markdown until its assistant message receives a durable identity. */
  handlePlanCaptured(capture: PlanCapture): void {
    this.execution(capture.threadId).handlePlanCapture(capture);
  }

  /** Submit answers and dispatch the complete answer turn through the command facade. */
  answerQuestions(
    threadId: string,
    answers: PlanAnswerInput[],
    permissionMode: PermissionMode | "default" = "default",
    reasoningLevel?: ReasoningLevel,
    thinking?: boolean,
  ): Promise<void> {
    return this.run(Effect.gen({ self: this }, function* () {
      const thread = this.threadRepo.findById(threadId);
      if (!thread) throw new Error(`Thread not found: ${threadId}`);
      const native = this.questions.pendingNative(threadId)[0];
      if (native) {
        const provider = this.providerRegistry.resolve(ProviderIdSchema.parse(thread.provider));
        const response: Effect.Effect<boolean, { readonly cause: unknown }> = provider.respondToPlanQuestions?.(threadId, native.requestId, answers) ?? Effect.succeed(false);
        // The provider owns failure settlement; a rejected competing answer must keep the current batch.
        if (!(yield* response)) {
          yield* this.settleNativeQuestionsEffect(native, "expired");
          throw new Error("Questions expired");
        }
        return;
      }
      if (answers.some(answer => isNativePlanQuestionId(answer.questionId))) throw new Error("Questions expired");
      const payload = this.questions.buildAnswerPayload(threadId, answers);
      yield* Effect.promise(() => this.commands.sendMessage({
        threadId,
        content: payload.content,
        permissionMode,
        model: thread.model ?? "claude-sonnet-4-6",
        attachments: [],
        reasoningLevel,
        provider: (thread.provider as ProviderId) ?? "claude",
        thinking,
        markPlanAnswerForMessageId: payload.markPlanAnswerForMessageId,
      }));
    }));
  }

  /** Settle the latest plan-question batch without sending a provider turn. */
  dismissQuestions(threadId: string): Promise<void> {
    return this.run(this.dismissQuestionsEffect(threadId));
  }

  private dismissQuestionsEffect(threadId: string): Effect.Effect<void, { readonly cause: unknown }> {
    return Effect.gen({ self: this }, function* () {
      const native = this.questions.pendingNative(threadId)[0];
      if (native) {
        const thread = this.threadRepo.findById(threadId);
        const provider = this.providerRegistry.resolve(ProviderIdSchema.parse(thread?.provider));
        const response: Effect.Effect<boolean, { readonly cause: unknown }> = provider.respondToPlanQuestions?.(threadId, native.requestId, "dismiss") ?? Effect.succeed(false);
        if (!(yield* response)) {
          yield* this.settleNativeQuestionsEffect(native, "expired");
        }
        return;
      }
      const assistantMessageId = yield* Effect.promise(() => this.questions.dismiss(threadId));
      if (assistantMessageId) broadcast("plan.dismissed", { threadId, assistantMessageId });
      if (this.threadRepo.findById(threadId)?.plan_phase === "questions") yield* Effect.promise(() => this.threadRepo.updatePlanPhase(threadId, null));
      this.threadRepo.publishPlanPhase(threadId);
    });
  }

  private run(task: Effect.Effect<void, { readonly cause: unknown }>): Promise<void> {
    if (this.resources.closed) return Promise.resolve();
    return this.resources.run(this.runner, task.pipe(Effect.mapError(failure => failure.cause)));
  }

  private runAcknowledged(task: Effect.Effect<void>): Promise<void> {
    if (this.resources.closed) return Promise.resolve();
    // Native responders may await a settlement callback; retain that acknowledgement during disposal.
    return this.resources.runAcknowledged(this.runner, task);
  }

  /** Record a capture already persisted by the execution worker. */
  markPlanPersisted(threadId: string): void {
    this.executionByThread.get(threadId)?.markPlanPersisted();
  }

  /** Clear volatile plan state once a turn reaches its terminal lifecycle. */
  clearTurn(threadId: string): void {
    this.executionByThread.delete(threadId);
  }

  private execution(threadId: string): PlanExecutionState {
    const state = this.executionByThread.get(threadId) ?? new PlanExecutionState();
    this.executionByThread.set(threadId, state);
    return state;
  }
}
