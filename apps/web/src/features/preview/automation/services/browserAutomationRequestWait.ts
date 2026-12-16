import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Cause, Clock, Deferred, Effect, Exit, Fiber, Scope } from "effect";

interface RequestWaitOwner {
  readonly scope: Scope.Scope;
  readonly targetScope: () => Scope.Scope;
  readonly runner: BoundaryRunner<never>;
  readonly wait: (milliseconds: number) => Effect.Effect<void>;
}

const owners = new WeakMap<AbortSignal, RequestWaitOwner>();

/** Finds the request and retained target that own a recording acquisition. */
export function browserRequestWaitOwner(signal?: AbortSignal): RequestWaitOwner | undefined {
  return signal ? owners.get(signal) : undefined;
}

/** Binds executor acquisitions to the exact request that supplied their signal. */
export function ownBrowserRequestWaits(signal: AbortSignal, owner: RequestWaitOwner): () => void {
  owners.set(signal, owner);
  return () => { owners.delete(signal); };
}

/** Retains DOM fake timers for executor callers outside the renderer runtime. */
export const browserRequestDomWait = (milliseconds: number) => Effect.scoped(Effect.gen(function* () {
  const completed = yield* Deferred.make<void>();
  yield* Effect.acquireRelease(
    Effect.sync(() => setTimeout(() => Deferred.doneUnsafe(completed, Effect.void), milliseconds)),
    (timer) => Effect.sync(() => clearTimeout(timer)),
  );
  yield* Deferred.await(completed);
}));

/** Acquires browser callbacks and releases them on completion, deadline or request closure. */
export function waitForBrowserRequest<A>(options: {
  readonly signal?: AbortSignal;
  readonly deadline: number;
  readonly cancelled: A;
  readonly expired: A;
  readonly acquire: (complete: (value: A) => void) => () => void;
}): Promise<A> {
  const owner = options.signal ? owners.get(options.signal) : undefined;
  const runner = owner?.runner ?? { run: runBoundary, start: startBoundary };
  const program = Effect.scoped(Effect.gen(function* () {
    if (options.signal?.aborted) return options.cancelled;
    const completed = yield* Deferred.make<A>();
    const complete = (value: A) => { Deferred.doneUnsafe(completed, Effect.succeed(value)); };
    const now = owner ? yield* Clock.currentTimeMillis : Date.now();
    yield* Effect.acquireRelease(Effect.sync(() => {
      const onAbort = () => complete(options.cancelled);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      return () => options.signal?.removeEventListener("abort", onAbort);
    }), (release) => Effect.sync(release));
    yield* Effect.acquireRelease(Effect.sync(() => options.acquire(complete)), (release) => Effect.sync(release));
    return yield* Effect.raceFirst(
      Deferred.await(completed),
      (owner?.wait ?? browserRequestDomWait)(Math.max(1, options.deadline - now)).pipe(Effect.as(options.expired)),
    );
  }));
  const scoped = owner ? program.pipe(Effect.forkIn(owner.scope, { startImmediately: true })) : Effect.forkChild(program, { startImmediately: true });
  return runner.run(scoped.pipe(Effect.flatMap(Fiber.await), Effect.flatMap((exit) => {
    if (Exit.isSuccess(exit)) return Effect.succeed(exit.value);
    if (Cause.hasInterruptsOnly(exit.cause)) return Effect.succeed(options.cancelled);
    return Effect.failCause(exit.cause);
  })));
}
