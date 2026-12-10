import { Cause, Clock, Context, Deferred, Duration, Effect, Exit, Fiber, Layer, Scope } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import type { PersistenceScope } from "../../../runtime/persistence/persistence-scope.js";

class AgentFeatureResourceScope {
  constructor(private readonly scope: Scope.Scope, private readonly clock: Clock.Clock, private readonly nodeTimers = false) {}

  /** Prevent callbacks and cached reads from admitting work after disposal. */
  get closed(): boolean {
    return this.scope.state._tag === "Closed";
  }

  /** Bind a facade's state to the same lifetime as its background work. */
  own<A>(runner: BoundaryRunner<never>, value: A, release: (value: A) => void): A {
    runner.start(Effect.acquireRelease(Effect.succeed(value), (resource) => Effect.sync(() => release(resource))).pipe(Scope.provide(this.scope)));
    return value;
  }

  /** Settle asynchronous facade resources before the feature lifetime finishes closing. */
  onDispose(runner: BoundaryRunner<never>, release: Effect.Effect<void>): void {
    runner.start(Scope.addFinalizer(this.scope, release));
  }

  /** Run a scan in the feature scope while preserving its Promise failure. */
  run<A, E>(runner: BoundaryRunner<never>, task: Effect.Effect<A, E>): Promise<A> {
    return runner.run(Effect.flatMap(Effect.forkIn(task, this.scope, { startImmediately: true }), Fiber.await)).then((exit) => {
      if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
      return exit.value;
    });
  }

  /** Own background feature continuations without leaving a detached Promise waiter. */
  startBackground(runner: BoundaryRunner<never>, task: Effect.Effect<unknown>): void {
    if (this.closed) return;
    runner.start(Effect.forkIn(task, this.scope, { startImmediately: true }));
  }

  /** Keep accepted plan projections and startup observations alive through persistence cleanup. */
  persistence(persistence: PersistenceScope) {
    const scope = Scope.makeUnsafe();
    persistence.start(Scope.addFinalizer(persistence.scope, Scope.close(scope, Exit.void)));
    return {
      resources: new AgentFeatureResourceScope(scope, this.clock, this.nodeTimers),
      // The child scope owns these fibers; their caller must survive server and persistence admission closing.
      runner: { run: runBoundary, start: startBoundary } satisfies BoundaryRunner<never>,
      close: () => runBoundary(Scope.close(scope, Exit.void)),
    };
  }

  /** Preserve a dispatched native acknowledgement even when scope closure interrupts its fiber. */
  runAcknowledged<A>(runner: BoundaryRunner<never>, task: Effect.Effect<A>): Promise<A> {
    return runner.run(Effect.gen({ self: this }, function* () {
      const result = yield* Deferred.make<A>();
      yield* Effect.forkIn(Deferred.complete(result, task).pipe(Effect.uninterruptible), this.scope, { startImmediately: true });
      return yield* Deferred.await(result);
    }));
  }

  /** Acquire a watcher and release it on either stopAll or layer disposal. */
  hold(runner: BoundaryRunner<never>, acquire: () => (() => void) | undefined): () => void {
    const task = Effect.scoped(Effect.gen(function* () {
      const release = yield* Effect.acquireRelease(Effect.sync(acquire), (release) => Effect.sync(() => release?.()));
      if (release) yield* Effect.never;
    }));
    return this.start(runner, task);
  }

  /** Own the roster's leading window while retaining existing Node fake-clock callers. */
  coalesce(runner: BoundaryRunner<never>, delay: number, callback: () => void): () => void {
    return this.start(runner, Effect.scoped(Effect.gen(function* () {
      const fired = Deferred.makeUnsafe<void>();
      yield* Effect.acquireRelease(Effect.sync(() => {
        const timer = setTimeout(() => {
          try { callback(); }
          finally { Deferred.doneUnsafe(fired, Effect.void); }
        }, delay);
        timer.unref();
        return timer;
      }), (timer) => Effect.sync(() => clearTimeout(timer)));
      yield* Deferred.await(fired);
    })));
  }

  /** Schedule the trailing debounce using the layer clock. */
  schedule(runner: BoundaryRunner<never>, delay: number, callback: () => void): () => void {
    return this.start(runner, this.sleep(delay).pipe(Effect.andThen(Effect.sync(callback))));
  }

  private start(runner: BoundaryRunner<never>, task: Effect.Effect<unknown>): () => void {
    return runner.start(Effect.scoped(Effect.gen({ self: this }, function* () {
      const fiber = yield* Effect.acquireRelease(
        Effect.forkIn(task, this.scope, { startImmediately: true }),
        Fiber.interrupt,
      );
      yield* Fiber.join(fiber);
    })));
  }

  private sleep(delay: number): Effect.Effect<void> {
    if (!this.nodeTimers) return this.clock.sleep(Duration.millis(delay));
    return Effect.scoped(Effect.gen(function* () {
      const fired = Deferred.makeUnsafe<void>();
      // Direct callers retain the Node timer seam used by existing facade tests.
      yield* Effect.acquireRelease(
        Effect.sync(() => setTimeout(() => Deferred.doneUnsafe(fired, Effect.void), delay)),
        (timer) => Effect.sync(() => clearTimeout(timer)),
      );
      yield* Deferred.await(fired);
    }));
  }
}

/** Owns disposable agent-feature work on the server's existing runtime. */
export class AgentFeatureResources extends Context.Service<AgentFeatureResources, AgentFeatureResourceScope>()("@mcode/server/AgentFeatureResources") {
  /** Acquire the feature lifetime and clock with the server layer. */
  static layer() {
    return Layer.effect(AgentFeatureResources)(Effect.gen(function* () {
      return new AgentFeatureResourceScope(yield* Effect.scope, yield* Clock.Clock);
    }));
  }

  /** Preserve synchronous construction for existing facade callers. */
  static make(): AgentFeatureResourceScope {
    return new AgentFeatureResourceScope(Scope.makeUnsafe(), Context.get(Context.empty(), Clock.Clock), true);
  }
}
