import { type NativeAgentProvider, type NativeGoalCapable, isNativeGoalCapable } from "@mcode/providers";
import { type AgentEvent, AgentEventType } from "@mcode/contracts/events/agent-event";
import { type GoalState, isGoalOpen } from "@mcode/contracts/models/goal";
import type { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import { goalCommandWriteOperations } from "./goal-command-write-operations.js";
import type { CommandContext, CommandOutcome } from "./command-router.js";
import { Effect } from "effect";
import { runBoundary } from "@mcode/shared/effect";
import { PersistenceScope } from "../../../runtime/persistence/persistence-scope.js";
import { repositoryWriteEffect } from "../../../runtime/persistence/sqlite/repository-write-effect.js";
import { goalOperation, goalProviderOperation, type GoalOperationError } from "../goals/goal-effects.js";

/** Goal commands receive the native provider resolved by the goal feature owner. */
export type GoalCommandContext = Omit<CommandContext, "provider"> & { readonly provider: NativeAgentProvider<{ readonly _tag: string; readonly cause: unknown }> };

type GoalProvider = NativeGoalCapable<{ readonly _tag: string; readonly cause: unknown }>;

/** Publishes synthesized agent events through the canonical stream. */
type PublishSynthesizedFn = (threadId: string, events: readonly AgentEvent[]) => void;

/** The shared writer commits complete goal command rows. */
interface GoalCommandDeps {
  readonly writer: ApplicationDatabaseWriter;
  readonly persistence?: PersistenceScope;
}

/** Matches `/goal`, optionally followed by an argument, across newlines. */
const GOAL_COMMAND = /^\s*\/goal\b\s*(.*)$/s;
const MAX_GOAL_OBJECTIVE_CHARS = 4000;
interface ClaudeNativeGoalCommandProvider {
  hasNativeGoalCommand(sessionId: string): boolean;
  setNativeGoalMirror(sessionId: string, condition: string): GoalState;
  clearNativeGoalMirror(sessionId: string): boolean;
}

function asClaudeNativeGoalCommandProvider(
  provider: GoalCommandContext["provider"],
): ClaudeNativeGoalCommandProvider | null {
  const candidate = provider as Partial<ClaudeNativeGoalCommandProvider>;
  return typeof candidate.hasNativeGoalCommand === "function" &&
    typeof candidate.setNativeGoalMirror === "function" &&
    typeof candidate.clearNativeGoalMirror === "function"
    ? (candidate as ClaudeNativeGoalCommandProvider)
    : null;
}

/**
 * The `/goal` app-native command. Holds only server-lifetime deps; the resolved
 * provider arrives per send via {@link CommandContext}. Any provider that
 * implements the goal capability gets `/goal` for free, which the router gates
 * through {@link requiredCapability}; on a provider without it the router passes
 * the command through so the model still sees what the user typed.
 */
export class GoalCommand {
  private readonly persistence: PersistenceScope;
  constructor(
    private readonly deps: GoalCommandDeps,
    private readonly publishSynthesized: PublishSynthesizedFn,
  ) { this.persistence = deps.persistence ?? new PersistenceScope(); }

  /** The session id the goal hook keys on, derived from the thread id. */
  private sessionName(threadId: string): string {
    return `mcode-${threadId}`;
  }

  /** Whether the content is a `/goal` invocation. */
  matches(content: string): boolean {
    return GOAL_COMMAND.test(content);
  }

  /** `/goal` is only meaningful on a provider that supports goal gating. */
  requiredCapability(provider: GoalCommandContext["provider"]): boolean {
    return isNativeGoalCapable(provider);
  }

  /** Prepare a typed goal objective for atomic install, dispatch, and rollback. */
  async prepareSet(ctx: GoalCommandContext, objective: string): Promise<CommandOutcome> {
    const arg = objective.trim();
    if (!isNativeGoalCapable(ctx.provider)) {
      throw new Error("The selected provider does not support goals.");
    }
    if (arg.length === 0 || arg.length > MAX_GOAL_OBJECTIVE_CHARS) {
      throw new Error(`Goal objectives must contain 1-${MAX_GOAL_OBJECTIVE_CHARS} characters.`);
    }

    const session = this.sessionName(ctx.threadId);
    const native = asClaudeNativeGoalCommandProvider(ctx.provider);
    const useNative = native?.hasNativeGoalCommand(session) === true;

    if (useNative) {
      return {
        kind: "rewrite",
        content: `/goal ${arg}`,
        effect: { kind: "goal", objective: arg, delivery: "native" },
      };
    }

    return {
      kind: "rewrite",
      content:
        `A goal has been set for this session: "${arg}". Treat this exactly ` +
        `as your directive: start working toward it now. The session will not ` +
        `stop until the goal is satisfied.`,
      effect: { kind: "goal", objective: arg, delivery: "provider" },
    };
  }

  /**
   * Route a `/goal` message. Returns {@link CommandOutcome} describing how the
   * caller should proceed. The SET form rewrites the wire payload and defers the
   * actual goal install to the goal lifecycle owner so a send failure cannot
   * leave a stale goal in the provider.
   */
  handle(ctx: GoalCommandContext): Promise<CommandOutcome> {
    return runBoundary(this.handleEffect(ctx).pipe(Effect.catch(failure => Effect.die(failure.cause))));
  }

  /** Route goal controls as a typed program while retaining the Promise facade. */
  handleEffect(ctx: GoalCommandContext): Effect.Effect<CommandOutcome, GoalOperationError> {
    return Effect.gen({ self: this }, function* () {
      const match = GOAL_COMMAND.exec(ctx.content);
      const provider = isNativeGoalCapable(ctx.provider) ? ctx.provider : null;
      if (!match || !provider) return { kind: "passthrough" };
      return yield* this.handleGoal(ctx, provider, match[1].trim());
    });
  }

  private handleGoal(
    ctx: GoalCommandContext,
    provider: GoalProvider,
    arg: string,
  ): Effect.Effect<CommandOutcome, GoalOperationError> {
    return Effect.gen({ self: this }, function* () {
      const lower = arg.toLowerCase();
      if (this.isControlArgument(arg, lower)) return yield* this.handleControl(ctx, provider, arg, lower);
      if (arg.length > MAX_GOAL_OBJECTIVE_CHARS) {
        yield* this.persistControlReply(
          ctx.threadId,
          ctx.content,
          `Goal is too long. Keep goals under ${MAX_GOAL_OBJECTIVE_CHARS} characters.`,
        );
        return { kind: "handled" };
      }

      return yield* goalOperation(() => this.prepareSet(ctx, arg));
    });
  }

  private isControlArgument(arg: string, lower: string): boolean {
    return arg === "" || lower === "show" || lower === "clear" || lower === "reset";
  }

  private handleControl(
    ctx: GoalCommandContext,
    provider: GoalProvider,
    arg: string,
    lower: string,
  ): Effect.Effect<CommandOutcome, GoalOperationError> {
    return Effect.gen({ self: this }, function* () {
      const nativeContent = this.nativeControlContent(ctx, lower);
      if (nativeContent) return { kind: "rewrite", content: nativeContent };
      const replyText = yield* this.controlReply(ctx, provider, arg, lower);
      yield* this.persistControlReply(ctx.threadId, ctx.content, replyText);
      return { kind: "handled" };
    });
  }

  private nativeControlContent(ctx: GoalCommandContext, lower: string): string | undefined {
    const native = asClaudeNativeGoalCommandProvider(ctx.provider);
    if (!native?.hasNativeGoalCommand(this.sessionName(ctx.threadId))) return undefined;
    return lower === "clear" || lower === "reset" ? "/goal off" : "/goal";
  }

  private controlReply(
    ctx: GoalCommandContext,
    provider: GoalProvider,
    arg: string,
    lower: string,
  ): Effect.Effect<string, GoalOperationError> {
    return Effect.gen({ self: this }, function* () {
      if (arg === "" || lower === "show") {
        const current = yield* goalProviderOperation(provider.getGoal(this.sessionName(ctx.threadId)));
        return isGoalOpen(current)
          ? `Active goal: "${current.objective}". Use \`/goal clear\` to remove it.`
          : `No active goal. Use \`/goal <condition>\` to set one.`;
      }
      const cleared = yield* goalProviderOperation(provider.clearGoal(this.sessionName(ctx.threadId)));
      this.broadcastGoalCleared(ctx.threadId, "cleared");
      return cleared ? `Goal cleared.` : `No active goal.`;
    });
  }

  /** Broadcast that the active goal has been cleared. */
  private broadcastGoalCleared(
    threadId: string,
    reason: "cleared" | "rollback" | "completed",
  ): void {
    this.publishSynthesized(threadId, [{
      type: AgentEventType.GoalCleared,
      threadId,
      reason,
    }]);
  }

  /**
   * Persist the user message and a synthetic confirmation pill in one
   * transaction, then broadcast the pill as a Message event.
   *
   * No Ended event is emitted: a control command never starts a provider turn,
   * so it must not touch turn running-state. Emitting Ended here would clear the
   * client's running-state for a real turn already in flight (the composer keys
   * `isAgentRunning` on it), which breaks message-queue coordination (#583). The
   * client mirror skips the optimistic running-state for control commands, so
   * there is nothing for an Ended to clear in the idle case either.
   */
  private persistControlReply(threadId: string, userText: string, replyText: string): Effect.Effect<void, GoalOperationError> {
    return Effect.gen({ self: this }, function* () {
      const { assistantMessageId } = yield* goalOperation(() => this.persistence.run(repositoryWriteEffect(
        "goal.persistControlReply",
        () => this.deps.writer.execute(goalCommandWriteOperations.persistControlReply, { threadId, userText, replyText }),
      ).pipe(Effect.catch(failure => Effect.die(failure.cause)))));

      this.publishSynthesized(threadId, [{
        type: AgentEventType.Message,
        threadId,
        content: replyText,
        tokens: null,
        messageId: assistantMessageId,
      }]);
    });
  }
}
