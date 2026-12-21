import type { Provider } from "@mcode/agent-model";
import type { ProviderRuntimeEvent } from "@mcode/contracts/events/provider-runtime-event";
import type { ApprovalOutcome, ApprovalRequestEnvelope, ApprovalRespondResult, ApprovalResponse } from "@mcode/contracts/models/approval";
import type { ApprovalReviewMode, InteractionMode, PermissionMode } from "@mcode/contracts/models/enums";
import type { GoalLookupResult, GoalState } from "@mcode/contracts/models/goal";
import type { NativePlanFileOutcome } from "@mcode/contracts/models/plan";
import type { PlanAnswer, PlanQuestionHandler } from "@mcode/contracts/models/plan-questions";
import type {
  ApprovalReviewSupport,
  CompletionOptions,
  NativePlanFileRef,
  PlanCapture,
  ProviderFileMutationStart,
  ProviderId,
  ProviderTurnDiffUpdate,
  TurnRequest,
  TurnSteerInput,
  TurnSteerOutcome,
} from "@mcode/contracts/providers/interfaces";
import type { ProviderModelInfo } from "@mcode/contracts/providers/models";
import type { ProviderStatusFacts } from "@mcode/contracts/providers/provider-status";
import type { ProviderUsageInfo } from "@mcode/contracts/providers/usage";
import type { Effect } from "effect";
import type { ProviderFailure } from "./provider-errors.js";

/** Synchronous notifications; canonical delivery continues through the host's receipt port. */
export interface NativeProviderEvents {
  event: ProviderRuntimeEvent;
  file_mutation_start: ProviderFileMutationStart;
  error: Error;
  approval_request: ApprovalRequestEnvelope;
  approval_resolved: { requestId: string; threadId: string; outcome: ApprovalOutcome };
  plan_captured: PlanCapture;
}

/**
 * Provider-owned commands, synchronous metadata and scoped notification handles.
 * Adapters may retain their existing tagged failures instead of normalizing them.
 */
export interface NativeAgentProvider<Failure extends { readonly _tag: string } = ProviderFailure> {
  readonly id: ProviderId;
  readonly descriptor: Provider;
  readonly subagentReporting: { childTranscript: boolean; childSteps: boolean } | null;
  readonly supportsCompletion: boolean;
  readonly maxInputCharactersPerTurn: number;

  /** Bind question handling synchronously during acquisition, before enabling native planning. */
  bindPlanQuestions?(handler: PlanQuestionHandler): void;
  /** Inspect native planning support without starting a turn. */
  supportsNativePlanQuestions?(): Effect.Effect<boolean, Failure>;
  /** Settle only after the provider acknowledges the answer or dismissal. */
  respondToPlanQuestions?(threadId: string, requestId: string, answers: PlanAnswer[] | "dismiss"): Effect.Effect<boolean, Failure>;
  /** Dispatch a turn when executed, retaining admission and cancellation ordering. */
  sendTurn(req: TurnRequest): Effect.Effect<void, Failure>;
  /** Add input to a running turn when the provider declares support. */
  steerTurn?(input: TurnSteerInput): Effect.Effect<TurnSteerOutcome, Failure>;
  /** Reconcile a proven native plan file before implementation. */
  prepareImplement?(input: { threadId: string; markdown: string; nativePlanFile: NativePlanFileRef | null }): Effect.Effect<NativePlanFileOutcome, Failure>;
  /** Stop a session and await provider-owned teardown. */
  stopSession(sessionId: string): Effect.Effect<void, Failure>;
  /** Mirror a title to a native session, using persisted identity when its runtime is unloaded. */
  setSessionTitle?(target: { sessionId: string; nativeSessionId: string | null; cwd: string }, title: string): Effect.Effect<void, Failure>;
  /** Stop one task owned by an existing provider session. */
  stopBackgroundTask?(sessionId: string, taskId: string): Effect.Effect<"stopped" | "not-running" | "settling", Failure>;
  /** Release every session and finish accepted-output delivery. */
  shutdown(): Effect.Effect<void, Failure>;
  /** List models available from this provider. */
  listModels(): Effect.Effect<ProviderModelInfo[], Failure>;
  /** Report advertised native modes, or null to retain static defaults. */
  listModes?(): Effect.Effect<string[] | null, Failure>;
  /** Fetch provider usage and quota state. */
  getUsage?(): Effect.Effect<ProviderUsageInfo, Failure>;
  /** Inspect sign-in state without treating an inconclusive probe as signed out. */
  describeStatus?(): Effect.Effect<ProviderStatusFacts, Failure>;
  /** Invalidate discovery metadata immediately after a CLI update. */
  clearCliVersionCache?(): void;
  /** Resolve an approval only after its native acknowledgement. */
  resolveApproval?(requestId: string, response: ApprovalResponse): Effect.Effect<ApprovalRespondResult, Failure>;
  /** Read pending approval envelopes without I/O. */
  listPendingApprovals?(threadId?: string): ApprovalRequestEnvelope[];
  /**
   * Register synchronously during scoped acquisition and return exact callback removal.
   * The acquiring scope owns that removal handle; delivery stays synchronous.
   */
  on<Event extends keyof NativeProviderEvents>(event: Event, handler: (payload: NativeProviderEvents[Event]) => void): () => void;
}

/** Provider that can inspect its approval-review support. */
export interface NativeApprovalReviewCapable<Failure extends { readonly _tag: string } = ProviderFailure> extends NativeAgentProvider<Failure> {
  getApprovalReviewSupport(input: { permissionMode: PermissionMode; interactionMode: InteractionMode; requestedMode: ApprovalReviewMode; model: string }): Effect.Effect<ApprovalReviewSupport, Failure>;
}

/** Provider that can interrupt an individual native child turn. */
export interface NativeChildTurnCancellable<Failure extends { readonly _tag: string } = ProviderFailure> extends NativeAgentProvider<Failure> {
  interruptChildTurn(sessionId: string, nativeThreadId: string, nativeTurnId: string): Effect.Effect<void, Failure>;
}

/** Provider with a required steering command. */
export type NativeTurnSteerCapable<Failure extends { readonly _tag: string } = ProviderFailure> = NativeAgentProvider<Failure> & {
  steerTurn: NonNullable<NativeAgentProvider<Failure>["steerTurn"]>;
};

/** Synchronous native diff registration whose exact removal is owned by its acquiring scope. */
export interface NativeTurnDiffSource {
  onTurnDiff(handler: (event: ProviderTurnDiffUpdate) => void): () => void;
}

/** Provider that supports one-shot utility completion. */
export interface NativeCompletionCapable<Failure extends { readonly _tag: string } = ProviderFailure> extends NativeAgentProvider<Failure> {
  readonly supportsCompletion: true;
  complete(prompt: string, model: string, cwd: string, options?: CompletionOptions): Effect.Effect<string, Failure>;
}

/** Provider with native or local goal commands, executed in the caller's fiber. */
export interface NativeGoalCapable<Failure extends { readonly _tag: string } = ProviderFailure> extends NativeAgentProvider<Failure> {
  setGoal(sessionId: string, condition: string): Effect.Effect<GoalState, Failure>;
  clearGoal(sessionId: string): Effect.Effect<boolean, Failure>;
  getGoal(sessionId: string): Effect.Effect<GoalState | undefined, Failure>;
  getGoalLookup?(sessionId: string): Effect.Effect<GoalLookupResult, Failure>;
}

/** Provider that can discard a pooled session before retry. */
export interface NativeSessionEvictable<Failure extends { readonly _tag: string } = ProviderFailure> extends NativeAgentProvider<Failure> {
  discardSession(sessionId: string): Effect.Effect<void, Failure>;
}

/** Synchronous registry lookup with native shutdown. */
export interface NativeProviderRegistry<Failure extends { readonly _tag: string } = ProviderFailure> {
  resolve(id: ProviderId): NativeAgentProvider<Failure>;
  resolveAll(): NativeAgentProvider<Failure>[];
  shutdown(): Effect.Effect<void, Failure>;
}

/** Narrow to approval-review inspection without executing provider work. */
export function isNativeApprovalReviewCapable<Failure extends { readonly _tag: string }>(provider: NativeAgentProvider<Failure>): provider is NativeApprovalReviewCapable<Failure> {
  return "getApprovalReviewSupport" in provider && typeof provider.getApprovalReviewSupport === "function";
}

/** Require both child-cancellation implementation and its supported declaration. */
export function isNativeChildTurnCancellable<Failure extends { readonly _tag: string }>(provider: NativeAgentProvider<Failure>): provider is NativeChildTurnCancellable<Failure> {
  return "interruptChildTurn" in provider && typeof provider.interruptChildTurn === "function"
    && provider.descriptor.capabilities.some((capability) => capability.name === "child-cancellation" && capability.support === "supported");
}

/** Require both steering implementation and its supported declaration. */
export function isNativeTurnSteerCapable<Failure extends { readonly _tag: string }>(provider: NativeAgentProvider<Failure>): provider is NativeTurnSteerCapable<Failure> {
  return typeof provider.steerTurn === "function"
    && provider.descriptor.capabilities.some((capability) => capability.name === "turn-steer" && capability.support === "supported");
}

/** Narrow to removable native diff registration. */
export function isNativeTurnDiffSource<Failure extends { readonly _tag: string }>(provider: NativeAgentProvider<Failure>): provider is NativeAgentProvider<Failure> & NativeTurnDiffSource {
  return "onTurnDiff" in provider && typeof provider.onTurnDiff === "function";
}

/** Require completion support and its implementation. */
export function isNativeCompletionCapable<Failure extends { readonly _tag: string }>(provider: NativeAgentProvider<Failure>): provider is NativeCompletionCapable<Failure> {
  return provider.supportsCompletion && "complete" in provider && typeof provider.complete === "function";
}

/** Require all goal operations before advertising goal support. */
export function isNativeGoalCapable<Failure extends { readonly _tag: string }>(provider: NativeAgentProvider<Failure>): provider is NativeGoalCapable<Failure> {
  return "setGoal" in provider && typeof provider.setGoal === "function"
    && "clearGoal" in provider && typeof provider.clearGoal === "function"
    && "getGoal" in provider && typeof provider.getGoal === "function";
}

/** Narrow to explicit session discard. */
export function isNativeSessionEvictable<Failure extends { readonly _tag: string }>(provider: NativeAgentProvider<Failure>): provider is NativeSessionEvictable<Failure> {
  return "discardSession" in provider && typeof provider.discardSession === "function";
}
