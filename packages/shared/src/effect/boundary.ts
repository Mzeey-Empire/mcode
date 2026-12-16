import { Effect, Schedule, type ManagedRuntime } from "effect";

/**
 * Runs Effect code from Promise-based callers, with every failure already mapped.
 *
 * An effect enters the boundary only when its error channel is `never` and its
 * requirements are exactly the services the runtime provides. Effect's own run
 * functions accept any error type and reject the Promise at runtime, so an agent
 * that forgets to map a failure only learns about it when a live run breaks.
 * Typing the parameter this way turns that omission into a compile error at the call.
 *
 * Only this file and runtime setup may call Effect's run functions
 * (`Effect.runPromise`, `runFork`, `runSync` and the `ManagedRuntime` equivalents).
 * Every other caller goes through a runner made here.
 */
export interface BoundaryRunner<R> {
  /** Runs `effect` on the runtime's services. Defects and interruptions still reject; typed failures cannot reach the Promise. */
  readonly run: <A>(effect: Effect.Effect<A, never, R>) => Promise<A>;
  /** Starts immediately and returns an idempotent synchronous interruption request. */
  readonly start: <A>(effect: Effect.Effect<A, never, R>) => () => void;
}

/** Adds result-bearing cancellation without changing existing provider runner contracts. */
export interface AbortableBoundaryRunner<R> extends BoundaryRunner<R> {
  /** Runs until completion or signal abortion; interruption rejects the Promise. */
  readonly runWithSignal: <A>(effect: Effect.Effect<A, never, R>, signal: AbortSignal) => Promise<A>;
}

/**
 * Builds the boundary runner for a surface that owns a `ManagedRuntime`.
 *
 * The runtime's own error channel must be `never`: a layer that can fail to build
 * must have that failure mapped before it becomes a runtime, so a boundary never
 * rejects with a construction error nobody handled.
 *
 * Only this file and runtime setup may call Effect's run functions; see {@link BoundaryRunner}.
 */
export function makeBoundaryRunner<R>(runtime: ManagedRuntime.ManagedRuntime<R, never>): AbortableBoundaryRunner<R> {
  return {
    run: (effect) => runtime.runPromise(effect),
    // Effect's run option checks the signal after evaluation, so guard before starting work too.
    runWithSignal: (effect, signal) => runtime.runPromise(
      Effect.suspend(() => signal.aborted ? Effect.interrupt : effect),
      { signal },
    ),
    start: (effect) => {
      const fiber = runtime.runFork(effect);
      return () => fiber.interruptUnsafe();
    },
  };
}

/**
 * Runs an effect that needs no services from a surface that has no runtime yet.
 *
 * An effect that still has an unmapped failure, or that requires a service, does
 * not compile. Provide its layers and map its failures first.
 *
 * Only this file and runtime setup may call Effect's run functions; see {@link BoundaryRunner}.
 */
export function runBoundary<A>(effect: Effect.Effect<A, never, never>): Promise<A> {
  return Effect.runPromise(effect);
}

/** Starts service-free work immediately and returns a synchronous interruption request. */
export function startBoundary<A>(effect: Effect.Effect<A, never, never>): () => void {
  const fiber = Effect.runFork(effect);
  return () => fiber.interruptUnsafe();
}

/**
 * Fires once after the delay, then completes. Cancellation is idempotent, including
 * after completion. A thrown callback exception terminates the fiber as a defect.
 */
export function startTimeout(delayMs: number, onFire: () => void): () => void {
  return startBoundary(Effect.sleep(delayMs).pipe(Effect.andThen(Effect.sync(onFire))));
}

/**
 * Ticks at a fixed period, starting after one period. Cancellation is idempotent.
 * A thrown callback exception terminates the fiber as a defect and stops ticking.
 */
export function startInterval(periodMs: number, onTick: () => void): () => void {
  // Fixed preserves setInterval's cadence instead of waiting a period after each callback.
  return startBoundary(Effect.schedule(Effect.sync(onTick), Schedule.fixed(periodMs)));
}
