import type { NativeAgentProvider, NativeApprovalReviewCapable, NativeChildTurnCancellable, NativeCodexProviderBoundary, NativeCompletionCapable, NativeGoalCapable, NativeProviderEvents, NativeSessionEvictable } from "@mcode/providers";
import type { Effect } from "effect";

type PromiseCommand<Command> = Command extends (...args: infer Args) => Effect.Effect<infer Value, infer _Failure>
  ? (...args: Args) => Promise<Value>
  : Command;
type PromiseCommands<Provider> = { [Key in keyof Provider]: PromiseCommand<Provider[Key]> };
type ImmediateCommand<Command> = Command extends (...args: infer Args) => Effect.Effect<infer Value, infer _Failure>
  ? (...args: Args) => Value | Promise<Value>
  : Command;

/** Scripts external provider responses while nativeProviderFixture owns the Effect invocation seam. */
export type ScriptedProvider = Omit<PromiseCommands<NativeAgentProvider>, "on" | "stopSession" | "shutdown"> & {
  on<Event extends keyof NativeProviderEvents>(event: Event, handler: (payload: NativeProviderEvents[Event]) => void): void;
  stopSession(sessionId: string): void | Promise<void>;
  shutdown(): void | Promise<void>;
};

/** Registry of scripted responses, converted once at a test's native provider seam. */
export interface ScriptedProviderRegistry {
  resolve(id: NativeAgentProvider["id"]): ScriptedProvider;
  resolveAll(): ScriptedProvider[];
  shutdown(): Promise<void>;
}

/** Goal scripts may return immediate state or an asynchronous native response. */
export type ScriptedGoalProvider = ScriptedProvider & {
  setGoal: ImmediateCommand<NativeGoalCapable["setGoal"]>;
  clearGoal: ImmediateCommand<NativeGoalCapable["clearGoal"]>;
  getGoal: ImmediateCommand<NativeGoalCapable["getGoal"]>;
  getGoalLookup?: ImmediateCommand<NonNullable<NativeGoalCapable["getGoalLookup"]>>;
};

/** Canonical delivery responses scripted by Codex orchestration tests. */
export type ScriptedCodexProvider = ScriptedProvider & PromiseCommands<Pick<NativeCodexProviderBoundary,
  "setCanonicalTurnDeliveryFailureHandler" | "fenceCanonicalTurnEvents" | "retireCanonicalTurnEvents">>;

/** Inspect an optional scripted approval-review response. */
export function isApprovalReviewCapable(provider: ScriptedProvider): provider is ScriptedProvider & PromiseCommands<Pick<NativeApprovalReviewCapable, "getApprovalReviewSupport">> {
  return "getApprovalReviewSupport" in provider && typeof provider.getApprovalReviewSupport === "function";
}

/** Retain the capability declaration check used by native child cancellation. */
export function isChildTurnCancellable(provider: ScriptedProvider): provider is ScriptedProvider & PromiseCommands<Pick<NativeChildTurnCancellable, "interruptChildTurn">> {
  return "interruptChildTurn" in provider && typeof provider.interruptChildTurn === "function"
    && provider.descriptor.capabilities.some((capability) => capability.name === "child-cancellation" && capability.support === "supported");
}

/** Inspect an optional scripted completion response. */
export function isCompletionCapable(provider: ScriptedProvider): provider is ScriptedProvider & PromiseCommands<Pick<NativeCompletionCapable, "complete">> {
  return provider.supportsCompletion && "complete" in provider && typeof provider.complete === "function";
}

/** Require every goal operation before invoking scripted goal responses. */
export function isGoalCapable(provider: ScriptedProvider): provider is ScriptedGoalProvider {
  return "setGoal" in provider && typeof provider.setGoal === "function"
    && "clearGoal" in provider && typeof provider.clearGoal === "function"
    && "getGoal" in provider && typeof provider.getGoal === "function";
}

/** Inspect optional scripted eviction without introducing a production compatibility path. */
export function isSessionEvictable(provider: ScriptedProvider): provider is ScriptedProvider & { discardSession: ImmediateCommand<NativeSessionEvictable["discardSession"]> } {
  return "discardSession" in provider && typeof provider.discardSession === "function";
}
