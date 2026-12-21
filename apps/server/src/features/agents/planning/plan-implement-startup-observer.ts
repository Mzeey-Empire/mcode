import { logger } from "@mcode/shared";
import type { ThreadStartupService } from "../../thread-startup/thread-startup-service.js";
import { subscribeCommittedCanonicalEvents } from "../canonical/committed-canonical-events.js";
import type { PlanService } from "./plan-service.js";
import { Effect, Exit, Scope } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { AgentFeatureResources } from "../composition/agent-feature-effects.js";

/** Settles Implement requests held by Setup after admission or terminal startup facts. */
export class PlanImplementStartupObserver {
  private scope: Scope.Closeable | undefined;
  private readonly pending = new Set<Promise<void>>();

  constructor(private readonly plans: Pick<PlanService, "settleStartup">,
    private readonly startups: Pick<ThreadStartupService, "subscribe" | "findByThreadId">,
    private readonly resources: typeof AgentFeatureResources.Service = AgentFeatureResources.make(),
    private readonly runner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary }) {
    resources.onDispose(runner, Effect.suspend(() => this.stopEffect()));
  }

  /** Begin observing durable facts once. */
  start(): void {
    if (this.scope || this.resources.closed) return;
    const scope = this.scope = Scope.makeUnsafe();
    this.runner.start(Effect.gen({ self: this }, function* () {
      yield* Effect.acquireRelease(Effect.sync(() => this.startups.subscribe(startup => {
        if (["completed", "cancelled", "failed", "interrupted"].includes(startup.state)) this.settle(startup.startupId);
      })), unsubscribe => Effect.sync(unsubscribe));
      yield* Effect.acquireRelease(Effect.sync(() => subscribeCommittedCanonicalEvents(events => {
        for (const event of events) {
          if (event.payload.type !== "turn.started") continue;
          const startup = this.startups.findByThreadId(event.routing.threadId);
          if (startup) this.settle(startup.startupId);
        }
      })), unsubscribe => Effect.sync(unsubscribe));
    }).pipe(Scope.provide(scope)));
  }

  /** Stop subscriptions and drain already observed transitions before writer shutdown. */
  stop(): Promise<void> {
    return this.runner.run(this.stopEffect());
  }

  private stopEffect(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const scope = this.scope;
      this.scope = undefined;
      if (scope) yield* Scope.close(scope, Exit.void);
      yield* Effect.promise(() => Promise.all(this.pending));
    });
  }

  private settle(startupId: string): void {
    if (!this.scope || this.resources.closed) return;
    const task = Effect.tryPromise({ try: () => this.plans.settleStartup(startupId), catch: (error: unknown) => error }).pipe(
      Effect.catch(error => Effect.sync(() => {
        logger.error("Plan Implement startup settlement failed", { startupId, error });
      })),
      // Settlement may already have accepted writer work; stop drains its publication too.
      Effect.uninterruptible,
    );
    const operation = this.resources.runAcknowledged(this.runner, task);
    this.pending.add(operation);
    void operation.then(() => { this.pending.delete(operation); });
  }
}
