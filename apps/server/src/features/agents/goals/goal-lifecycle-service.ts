import { inject, injectable } from "tsyringe";
import { Cause, Effect } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { AgentFeatureResources } from "../composition/agent-feature-effects.js";
import { PersistenceScope } from "../../../runtime/persistence/persistence-scope.js";
import { goalOperation, goalProviderOperation, type GoalOperationError } from "./goal-effects.js";
import { AgentEventType, type AgentEvent } from "@mcode/contracts/events/agent-event";
import type { ProviderId } from "@mcode/contracts/providers/interfaces";
import { isNativeGoalCapable, type NativeGoalCapable, type NativeClaudeProviderBoundary } from "@mcode/providers";
import { NativeProviderRegistry } from "../../providers/composition/provider-resources.js";
import { isGoalOpen, type GoalLookupResult, type GoalState } from "@mcode/contracts/models/goal";
import { logger } from "@mcode/shared";
import { CanonicalAgentBoundary } from "../canonical/canonical-agent-boundary.js";
import { publishSynthesizedAgentEvents } from "../canonical/synthesized-agent-event-publication.js";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { GoalCommand, type GoalCommandContext } from "../commands/goal-command.js";
import type {
  CommandOutcome,
  GoalCommandEffectIntent,
} from "../commands/command-router.js";
import { AgentRuntimeCommandPort } from "../orchestration/agent-turn-command-port.js";
import { isRunningRuntime } from "../orchestration/agent-service-helpers.js";
import { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";

type AgentMessage = Extract<AgentEvent, { type: "message" }>;
type GoalProvider = NativeGoalCapable<{ readonly _tag: string; readonly cause: unknown }>;

type NativeGoalProvider = Pick<NativeClaudeProviderBoundary,
  "hasNativeGoalCommand" | "setNativeGoalMirror" | "clearNativeGoalMirror" | "runNativeGoalCommand">;

const GOAL_ACHIEVED_RECEIPT_RE = /^Goal achieved in \d+s\.$/;
const DIRECT_RESPONSE_GOAL_RE = /^\s*(?:say|reply|respond|answer)(?:\s+with)?\s+(.+?)\s*$/i;
const MAX_PENDING_EFFECTS = 64;

/** A stable receipt for a goal effect owned by the goal feature. */
export interface GoalCommandEffectReceipt {
  readonly kind: "goal";
  readonly id: string;
}

type GoalEffectState = "prepared" | "reserved" | "dispatched";

interface GoalEffect {
  readonly threadId: string;
  readonly provider: GoalProvider;
  readonly native: NativeGoalProvider | null;
  readonly objective: string;
  readonly delivery: GoalCommandEffectIntent["delivery"];
  state: GoalEffectState;
}

/** Owns goal commands, native lifecycle reconciliation, and goal lookups. */
@injectable()
export class GoalLifecycleService {
  private readonly nativeRefreshes = new Set<string>();
  private readonly command: GoalCommand;
  private nextEffectId = 0;
  private readonly effects = new Map<string, GoalEffect>();

  constructor(
    @inject(ThreadRepo) private readonly threads: ThreadRepo,
    @inject(NativeProviderRegistry.key) private readonly providers: Pick<typeof NativeProviderRegistry.Service, "resolve">,
    @inject(ApplicationDatabaseWriter) writer: ApplicationDatabaseWriter,
    @inject(AgentRuntimeCommandPort) private readonly runtime: AgentRuntimeCommandPort,
    @inject(CanonicalAgentBoundary) private readonly canonical: Pick<CanonicalAgentBoundary, "recordSynthesizedPublications">,
    private readonly resources: typeof AgentFeatureResources.Service = AgentFeatureResources.make(),
    private readonly runner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
    persistence: PersistenceScope = new PersistenceScope(),
  ) {
    this.command = new GoalCommand({ writer, persistence },
      (threadId, events) => publishSynthesizedAgentEvents(canonical, threadId, events));
  }

  /** Route a goal command before the owning execution facade dispatches a provider turn. */
  async routeCommand(context: Omit<GoalCommandContext, "provider"> & { readonly provider: { readonly id: ProviderId } }, objective?: string): Promise<CommandOutcome | { readonly kind: "rewrite"; readonly content: string; readonly commandEffect: GoalCommandEffectReceipt }> {
    return this.run(Effect.gen({ self: this }, function* () {
      const nativeContext = { ...context, provider: this.providers.resolve(context.provider.id) };
      const outcome = yield* objective === undefined
        ? this.command.handleEffect(nativeContext)
        : goalOperation(() => this.command.prepareSet(nativeContext, objective));
      return this.registerEffect(nativeContext, outcome);
    }));
  }

  /** Move a prepared goal effect into the runtime-reserved state. */
  reserveCommandEffect(receipt: GoalCommandEffectReceipt): void {
    const effect = this.requireEffect(receipt);
    if (effect.state !== "prepared") throw new Error(`Goal effect is not prepared: ${receipt.id}`);
    effect.state = "reserved";
  }

  /** Install the goal only after provider dispatch is about to begin. */
  async dispatchCommandEffect(receipt: GoalCommandEffectReceipt): Promise<void> {
    const effect = this.requireEffect(receipt);
    if (effect.state !== "reserved") throw new Error(`Goal effect is not reserved: ${receipt.id}`);
    const sessionId = this.sessionId(effect.threadId);
    if (effect.delivery === "native") {
      if (!effect.native) throw new Error("Native goal effect lost its native provider");
      const goal = effect.native.setNativeGoalMirror(sessionId, effect.objective);
      this.broadcastGoalUpdated(effect.threadId, goal);
    } else {
      await this.run(Effect.gen({ self: this }, function* () {
        const goal = yield* goalProviderOperation(effect.provider.setGoal(sessionId, effect.objective));
        this.broadcastGoalUpdated(effect.threadId, goal);
      }));
    }
    effect.state = "dispatched";
  }

  /** Roll back a goal only after its provider-visible state was installed. */
  async rollbackCommandEffect(receipt: GoalCommandEffectReceipt): Promise<void> {
    const effect = this.takeEffect(receipt);
    if (!effect || effect.state !== "dispatched") return;
    const sessionId = this.sessionId(effect.threadId);
    if (effect.delivery === "native") {
      effect.native?.clearNativeGoalMirror(sessionId);
    } else {
      await this.run(Effect.gen({ self: this }, function* () {
        yield* goalProviderOperation(effect.provider.clearGoal(sessionId));
        this.broadcastGoalCleared(effect.threadId, "rollback");
      }));
      return;
    }
    this.broadcastGoalCleared(effect.threadId, "rollback");
  }

  /** Release a terminal goal effect after a successful terminalization. */
  completeCommandEffect(receipt: GoalCommandEffectReceipt): void {
    this.takeEffect(receipt);
  }

  /** Return the lifecycle state used by focused tests and diagnostics. */
  commandEffectState(receipt: GoalCommandEffectReceipt): GoalEffectState | null {
    return this.effects.get(receipt.id)?.state ?? null;
  }

  /** Return the bounded number of prepared goal effects retained by this owner. */
  pendingCommandEffectCount(): number {
    return this.effects.size;
  }

  /** Return a thread's current open goal without starting provider work. */
  async get(threadId: string): Promise<GoalLookupResult> {
    return this.run(Effect.gen({ self: this }, function* () {
      const thread = this.requireThread(threadId);
      const providerId = (thread.provider ?? "claude") as ProviderId;
      const provider: GoalCommandContext["provider"] = this.providers.resolve(providerId);
      if (!isNativeGoalCapable(provider)) return this.unsupported();
      const getGoalLookup = provider.getGoalLookup;
      const result = getGoalLookup
        ? yield* goalProviderOperation(getGoalLookup.call(provider, this.sessionId(threadId)))
        : {
            goal: yield* goalProviderOperation(provider.getGoal(this.sessionId(threadId))),
            authoritative: false,
            source: providerId === "codex" ? "codex-cache" as const : "claude-wrapper" as const,
            reason: "missing" as const,
          };
      return { ...result, goal: isGoalOpen(result.goal) ? result.goal : null };
    }));
  }

  /** Clear a goal without creating transcript rows or a new provider turn. */
  async clear(threadId: string): Promise<GoalLookupResult> {
    return this.run(Effect.gen({ self: this }, function* () {
      const thread = this.requireThread(threadId);
      const providerId = (thread.provider ?? "claude") as ProviderId;
      const provider: GoalCommandContext["provider"] = this.providers.resolve(providerId);
      if (!isNativeGoalCapable(provider)) return this.unsupported();
      const native = this.nativeProvider(provider);
      const sessionId = this.sessionId(threadId);
      if (native?.hasNativeGoalCommand(sessionId)) return yield* this.clearNative(threadId, provider, native);
      return yield* this.clearProvider(providerId, provider, sessionId);
    }));
  }

  /** Observe one assistant message for a direct-response goal completion. */
  onAssistantMessage(providerId: ProviderId, event: AgentMessage): void {
    if (this.resources.closed) return;
    const provider: GoalCommandContext["provider"] = this.providers.resolve(providerId);
    if (!isNativeGoalCapable(provider) || GOAL_ACHIEVED_RECEIPT_RE.test(event.content.trim())) return;
    this.resources.startBackground(this.runner, this.completeDirectResponse(provider, event).pipe(
      Effect.catch(failure => Effect.die(failure.cause)),
      Effect.catchCause(cause => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.void;
        return Effect.sync(() => {
          const error = Cause.squash(cause);
          logger.warn("Direct-response goal completion check failed", {
            threadId: event.threadId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }),
    ));
  }

  /** Reconcile a native goal only after a turn finishes and no turn remains active. */
  refreshAfterTurn(threadId: string): void {
    if (this.resources.closed) return;
    if (this.nativeRefreshes.has(threadId) || this.isActive(threadId)) return;
    const thread = this.threads.findById(threadId);
    if (!thread || thread.provider !== "claude") return;
    const provider: GoalCommandContext["provider"] = this.providers.resolve("claude");
    const native = this.nativeProvider(provider);
    const sessionId = this.sessionId(threadId);
    if (!native?.hasNativeGoalCommand(sessionId) || !isNativeGoalCapable(provider)) return;
    this.nativeRefreshes.add(threadId);
    this.resources.startBackground(this.runner, this.refreshNativeGoal(provider, native, threadId, sessionId).pipe(
      Effect.ensuring(Effect.sync(() => this.nativeRefreshes.delete(threadId))),
      Effect.catch(({ cause: error }) => Effect.sync(() => logger.warn("Native goal refresh failed", { threadId, error }))),
    ));
  }

  private clearNative(
    threadId: string,
    provider: GoalProvider,
    native: NativeGoalProvider,
  ): Effect.Effect<GoalLookupResult, GoalOperationError> {
    return Effect.gen({ self: this }, function* () {
      const sessionId = this.sessionId(threadId);
      const lookup = yield* this.lookup(provider, sessionId, "claude-cache");
      const current = isGoalOpen(lookup.goal) ? lookup.goal : null;
      if (current && this.isActive(threadId)) {
        return { goal: current, authoritative: false, source: "claude-cache", reason: "busy" };
      }
      const result = yield* goalProviderOperation(native.runNativeGoalCommand(sessionId, "/goal off"));
      const nativeResult = this.nativeClearResult(result, current);
      if (nativeResult) return nativeResult;
      const after = yield* this.lookup(provider, sessionId, "claude-cache");
      return { goal: isGoalOpen(after.goal) ? after.goal : current, authoritative: false, source: "claude-cache", reason: "missing" };
    });
  }

  private nativeClearResult(
    result: Effect.Success<ReturnType<NativeGoalProvider["runNativeGoalCommand"]>>,
    current: GoalState | null,
  ): GoalLookupResult | undefined {
    if (result?.kind === "cleared" || result?.kind === "empty") {
      return { goal: null, authoritative: true, source: "claude-native-command" };
    }
    if (result?.kind === "unavailable") {
      return {
        goal: current,
        authoritative: false,
        source: "claude-cache",
        reason: current ? "missing" : "not-materialized",
      };
    }
    return undefined;
  }

  private clearProvider(
    providerId: ProviderId,
    provider: GoalProvider,
    sessionId: string,
  ): Effect.Effect<GoalLookupResult, GoalOperationError> {
    return Effect.gen({ self: this }, function* () {
      const source = providerId === "codex" ? "codex-native" as const : "claude-wrapper" as const;
      if (yield* goalProviderOperation(provider.clearGoal(sessionId))) {
        const getGoalLookup = provider.getGoalLookup;
        if (providerId !== "codex" || !getGoalLookup) {
          return { goal: null, authoritative: true, source };
        }
        const lookup = yield* goalProviderOperation(getGoalLookup.call(provider, sessionId));
        if (lookup.source === "codex-native" && lookup.authoritative) {
          return { goal: null, authoritative: true, source };
        }
        return { ...lookup, goal: isGoalOpen(lookup.goal) ? lookup.goal : null };
      }
      const lookup = yield* this.lookup(provider, sessionId, providerId === "codex" ? "codex-cache" : "claude-wrapper");
      return { ...lookup, goal: isGoalOpen(lookup.goal) ? lookup.goal : null };
    });
  }

  private completeDirectResponse(provider: GoalProvider, event: AgentMessage): Effect.Effect<void, GoalOperationError> {
    return Effect.gen({ self: this }, function* () {
      const goal = yield* goalProviderOperation(provider.getGoal(this.sessionId(event.threadId)));
      if (!isGoalOpen(goal) || !this.matchesDirectResponse(goal, event.content)) return;
      if (!(yield* goalProviderOperation(provider.clearGoal(this.sessionId(event.threadId))))) {
        logger.warn("Direct-response goal matched but provider did not clear it", {
          threadId: event.threadId,
          providerId: goal.providerId,
          objective: goal.objective,
        });
        return;
      }
      const now = Date.now();
      publishSynthesizedAgentEvents(this.canonical, event.threadId, [{
        type: AgentEventType.GoalUpdated,
        threadId: event.threadId,
        goal: { ...goal, status: "complete", timeUsedSeconds: this.elapsedSeconds(goal, now), updatedAt: now, controls: { ...goal.controls, canClear: false } },
      }, {
        type: AgentEventType.GoalCleared,
        threadId: event.threadId,
        providerId: goal.providerId ?? "unknown",
        reason: "completed",
        turnId: goal.turnId ?? null,
      }]);
    });
  }

  private refreshNativeGoal(
    provider: GoalProvider,
    native: NativeGoalProvider,
    threadId: string,
    sessionId: string,
  ): Effect.Effect<void, GoalOperationError> {
    return Effect.gen({ self: this }, function* () {
      const before = yield* goalProviderOperation(provider.getGoal(sessionId));
      if (!isGoalOpen(before) || this.isActive(threadId)) return;
      const result = yield* goalProviderOperation(native.runNativeGoalCommand(sessionId, "/goal"));
      if (result?.kind !== "empty") return;
      const now = Date.now();
      publishSynthesizedAgentEvents(this.canonical, threadId, [{
        type: AgentEventType.GoalUpdated,
        threadId,
        goal: { ...before, status: "complete", timeUsedSeconds: this.elapsedSeconds(before, now), updatedAt: now, controls: { ...before.controls, canClear: false } },
      }, {
        type: AgentEventType.GoalCleared,
        threadId,
        providerId: before.providerId ?? "claude",
        reason: "completed",
        turnId: before.turnId ?? null,
      }]);
    });
  }

  private lookup(
    provider: GoalProvider,
    sessionId: string,
    source: "claude-cache" | "codex-cache" | "claude-wrapper",
  ): Effect.Effect<GoalLookupResult, GoalOperationError> {
    return Effect.gen(function* () {
      const getGoalLookup = provider.getGoalLookup;
      return getGoalLookup
        ? yield* goalProviderOperation(getGoalLookup.call(provider, sessionId))
        : { goal: (yield* goalProviderOperation(provider.getGoal(sessionId))) ?? null, authoritative: false, source, reason: "missing" };
    });
  }

  private run<A>(task: Effect.Effect<A, GoalOperationError>): Promise<A> {
    const program = task.pipe(Effect.catch(failure => Effect.die(failure.cause)));
    // Existing lookup callers also construct a read-only facade from its prototype.
    return this.resources ? this.resources.run(this.runner, program) : runBoundary(program);
  }

  private nativeProvider(provider: GoalCommandContext["provider"]): NativeGoalProvider | null {
    const candidate = provider as Partial<NativeGoalProvider>;
    return typeof candidate.hasNativeGoalCommand === "function"
      && typeof candidate.setNativeGoalMirror === "function"
      && typeof candidate.clearNativeGoalMirror === "function"
      && typeof candidate.runNativeGoalCommand === "function"
      ? candidate as NativeGoalProvider
      : null;
  }

  private isActive(threadId: string): boolean {
    return this.runtime.runtimeSnapshots().some((snapshot) => snapshot.threadId === threadId && isRunningRuntime(snapshot));
  }

  private registerEffect(
    context: GoalCommandContext,
    outcome: CommandOutcome,
  ): CommandOutcome | { readonly kind: "rewrite"; readonly content: string; readonly commandEffect: GoalCommandEffectReceipt } {
    if (outcome.kind !== "rewrite" || !outcome.effect) return outcome;
    if (this.effects.size >= MAX_PENDING_EFFECTS) throw new Error("Too many pending goal command effects");
    const provider = context.provider;
    if (!isNativeGoalCapable(provider)) throw new Error("The selected provider does not support goals.");
    const id = `goal-effect-${++this.nextEffectId}`;
    this.effects.set(id, {
      threadId: context.threadId,
      provider,
      native: this.nativeProvider(provider),
      objective: outcome.effect.objective,
      delivery: outcome.effect.delivery,
      state: "prepared",
    });
    return { kind: "rewrite", content: outcome.content, commandEffect: { kind: "goal", id } };
  }

  private requireEffect(receipt: GoalCommandEffectReceipt): GoalEffect {
    const effect = this.effects.get(receipt.id);
    if (!effect) throw new Error(`Goal effect not found: ${receipt.id}`);
    return effect;
  }

  private takeEffect(receipt: GoalCommandEffectReceipt): GoalEffect | undefined {
    const effect = this.effects.get(receipt.id);
    this.effects.delete(receipt.id);
    return effect;
  }

  private broadcastGoalUpdated(threadId: string, goal: GoalState): void {
    publishSynthesizedAgentEvents(this.canonical, threadId, [{
      type: AgentEventType.GoalUpdated,
      threadId,
      goal,
    }]);
  }

  private broadcastGoalCleared(threadId: string, reason: "rollback"): void {
    publishSynthesizedAgentEvents(this.canonical, threadId, [{
      type: AgentEventType.GoalCleared,
      threadId,
      reason,
    }]);
  }

  private requireThread(threadId: string) {
    const thread = this.threads.findById(threadId);
    if (!thread) throw new Error(`Thread not found: ${threadId}`);
    return thread;
  }

  private unsupported(): GoalLookupResult {
    return { goal: null, authoritative: true, source: "unsupported", reason: "unsupported-provider" };
  }

  private sessionId(threadId: string): string {
    return `mcode-${threadId}`;
  }

  private matchesDirectResponse(goal: GoalState, content: string): boolean {
    const match = DIRECT_RESPONSE_GOAL_RE.exec(goal.objective);
    if (!match) return false;
    return this.normalizeGoalText(content) === this.normalizeGoalText(match[1]);
  }

  private normalizeGoalText(value: string): string {
    const trimmed = value.trim();
    const unquoted = /^(["'`“‘])(.*)(["'`”’])$/.exec(trimmed)?.[2] ?? trimmed;
    return unquoted.replace(/\s+/g, " ").replace(/[.!?]+$/g, "").trim().toLowerCase();
  }

  private elapsedSeconds(goal: GoalState, now: number): number {
    const created = goal.createdAt < 1_000_000_000_000 ? goal.createdAt * 1000 : goal.createdAt;
    return Math.max(goal.timeUsedSeconds, Math.floor((now - created) / 1000), 0);
  }
}
