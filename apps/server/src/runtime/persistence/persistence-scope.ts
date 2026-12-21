import { Deferred, Effect, Exit, Fiber, Scope } from "effect";
import { runBoundary, startBoundary } from "@mcode/shared/effect";

interface Timer {
  schedule(callback: () => void, delayMs: number): () => void;
}

/** Owns persistence fibers until bootstrap closes them before the database writer. */
export class PersistenceScope {
  readonly scope = Scope.makeUnsafe();
  private closing: Promise<void> | undefined;
  private stopped = false;

  /** Admission stops synchronously before scope finalizers start. */
  get isClosed(): boolean { return this.stopped; }

  /** Run service-free persistence work independently of the disposed server runner. */
  run<A>(effect: Effect.Effect<A>): Promise<A> {
    return runBoundary(Effect.flatMap(Effect.forkIn(effect, this.scope, { startImmediately: true }), Fiber.join));
  }

  /** Start a persistence fiber and return a synchronous interruption request. */
  start(effect: Effect.Effect<unknown>): () => void {
    let cancel = () => {};
    startBoundary(Effect.map(Effect.forkIn(effect, this.scope, { startImmediately: true }), (fiber) => {
      cancel = () => fiber.interruptUnsafe();
    }));
    return () => cancel();
  }

  /** Own the injected timer until it fires, is cancelled, or persistence closes. */
  schedule(callback: () => void, delayMs: number, timer?: Timer): () => void {
    return this.start(this.timed(callback, delayMs, timer));
  }

  /** Wake a Promise caller on elapsed time or scope closure; it must recheck admission. */
  wait(delayMs: number): Promise<void> {
    if (this.isClosed) return Promise.resolve();
    return new Promise((resolve) => {
      this.start(this.timed(() => {}, delayMs).pipe(Effect.ensuring(Effect.sync(resolve))));
    });
  }

  private timed(callback: () => void, delayMs: number, timer?: Timer): Effect.Effect<void> {
    return Effect.scoped(Effect.gen({ self: this }, function* () {
      const fired = Deferred.makeUnsafe<void>();
      // Keep Node timers so existing fake-clock tests exercise the same acquisition and release path.
      const onTimeout = () => {
        try { if (!this.isClosed) callback(); }
        finally { Deferred.doneUnsafe(fired, Effect.void); }
      };
      if (timer) {
        yield* Effect.acquireRelease(Effect.sync(() => timer.schedule(onTimeout, delayMs)), (cancel) => Effect.sync(cancel));
      } else {
        yield* Effect.acquireRelease(Effect.sync(() => setTimeout(onTimeout, delayMs)), (handle) => Effect.sync(() => clearTimeout(handle)));
      }
      yield* Deferred.await(fired);
    }));
  }

  /** Uses an independent boundary because the server runtime has already been disposed. */
  close(): Promise<void> {
    this.stopped = true;
    return this.closing ??= runBoundary(Scope.close(this.scope, Exit.void));
  }
}
