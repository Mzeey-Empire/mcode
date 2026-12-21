import { Cause, Clock, Context, Deferred, Duration, Effect, Exit, Fiber, Layer, Scope } from "effect";
import type { BoundaryRunner } from "@mcode/shared/effect";
import type { PersistenceScope } from "../../../runtime/persistence/persistence-scope.js";
import type { TurnResumeSchedulerClock, TurnResumeSchedulerTasks } from "../recovery/turn-resume-scheduler.js";
import { serverWorkTrace, type ServerWorkTrace } from "../diagnostics/server-work-trace.js";

class AgentResourceScope {
  constructor(private readonly scope: Scope.Scope, private readonly clock: Clock.Clock, private readonly nodeTimers = false) {}

  /** Run disposable recovery work without changing its Promise error at the facade. */
  run<A, E>(runner: BoundaryRunner<never>, task: Effect.Effect<A, E>): Promise<A> {
    return runner.run(Effect.flatMap(Effect.forkIn(task, this.scope, { startImmediately: true }), Fiber.await)).then((exit) => {
      if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
      return exit.value;
    });
  }

  /** Own late notice work even after its originating request has returned. */
  start(runner: BoundaryRunner<never>, task: Effect.Effect<unknown>): () => void {
    let cancel = () => {};
    runner.start(Effect.map(Effect.forkIn(task, this.scope, { startImmediately: true }), (fiber) => {
      cancel = () => fiber.interruptUnsafe();
    }));
    return () => cancel();
  }

  /** Production uses the layer clock; direct callers retain their Node fake-timer seam. */
  sleep(delay: number): Effect.Effect<void> {
    if (!this.nodeTimers) return this.clock.sleep(Duration.millis(delay));
    return Effect.scoped(Effect.gen(function* () {
      const fired = Deferred.makeUnsafe<void>();
      // Existing direct recovery tests fake Node timers, so acquire and release that same timer.
      yield* Effect.acquireRelease(
        Effect.sync(() => setTimeout(() => Deferred.doneUnsafe(fired, Effect.void), delay)),
        (timer) => Effect.sync(() => clearTimeout(timer)),
      );
      yield* Deferred.await(fired);
    }));
  }

  /** Abandon a hung stop at its existing bound, cancelling its disposable continuation. */
  waitForStop<E>(stop: Effect.Effect<unknown, E>, timeoutMs: number): Effect.Effect<boolean, E> {
    return Effect.raceFirst(
      stop.pipe(Effect.as(false)),
      this.sleep(timeoutMs).pipe(Effect.as(true)),
    );
  }

  /** Own resume sleeps and admissions while acknowledged writer work retains its persistence lifetime. */
  resumeScheduler(runner: BoundaryRunner<never>, persistence: PersistenceScope): TurnResumeSchedulerTasks & { clock: TurnResumeSchedulerClock } {
    let nextTimer = 0;
    const timers = new Map<number, () => void>();
    return {
      clock: {
        now: () => this.clock.currentTimeMillisUnsafe(),
        setTimeout: (callback, delay) => {
          const id = ++nextTimer;
          const timer = this.clock.sleep(Duration.millis(delay)).pipe(
            Effect.andThen(Effect.promise(callback)),
            Effect.ensuring(Effect.sync(() => { timers.delete(id); })),
          );
          let cancel = () => {};
          runner.start(Effect.map(Effect.forkIn(timer, this.scope, { startImmediately: true }), (fiber) => {
            cancel = () => fiber.interruptUnsafe();
          }));
          timers.set(id, () => cancel());
          return id;
        },
        clearTimeout: (id) => {
          if (typeof id !== "number") return;
          timers.get(id)?.();
          timers.delete(id);
        },
      },
      run: (callback) => runner.run(Effect.gen({ self: this }, function* () {
        const task = Effect.suspend(() => {
          let completion = Promise.resolve();
          return Effect.promise((signal) => { completion = callback(signal); return completion; }).pipe(
            // Cancellation stops admission, but a writer already deleting the row must settle before restoration.
            Effect.onInterrupt(() => Effect.promise(() => persistence.run(Effect.promise(() => completion)))),
          );
        });
        const fiber = yield* Effect.forkIn(task, this.scope, { startImmediately: true });
        const exit = yield* Fiber.await(fiber);
        if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) yield* Effect.failCause(exit.cause);
      })),
    };
  }

  /** Bind the existing controller after its circular facade dependencies are assembled. */
  bindController(acquire: () => () => void, runner: BoundaryRunner<never>): void {
    runner.start(Effect.acquireRelease(
      Effect.sync(acquire),
      (unsubscribe) => Effect.sync(unsubscribe),
    ).pipe(Scope.provide(this.scope)));
  }
}

/** Owns agent controller subscriptions and diagnostics on the server's existing runtime. */
export class AgentResources extends Context.Service<AgentResources, AgentResourceScope>()("@mcode/server/AgentResources") {
  /** Acquire the probe with the layer and release it alongside controller subscriptions. */
  static layer(trace: ServerWorkTrace | null = serverWorkTrace) {
    return Layer.effect(AgentResources)(Effect.gen(function* () {
      // Keep the Node interval so fake-clock callers exercise its actual acquisition and release.
      if (trace) yield* Effect.acquireRelease(Effect.sync(() => trace.start()), () => Effect.sync(() => trace.stop()));
      return new AgentResourceScope(yield* Effect.scope, yield* Clock.Clock);
    }));
  }

  /** Isolated synchronous construction for existing direct controller callers. */
  static make(): AgentResourceScope {
    return new AgentResourceScope(Scope.makeUnsafe(), Context.get(Context.empty(), Clock.Clock), true);
  }
}
