import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect";

interface SurfaceWaitOwner {
  readonly scope: Scope.Scope;
  readonly runner: BoundaryRunner<never>;
  readonly wait: (milliseconds: number) => Effect.Effect<void>;
}

let activeOwner: SurfaceWaitOwner | undefined;
const pendingScopes = new Set<BrowserSurfaceScope>();

// Standalone adapter tests use DOM fake timers; renderer sessions use Effect.sleep.
const domWait = (milliseconds: number) => Effect.scoped(Effect.gen(function* () {
  const completed = yield* Deferred.make<void>();
  yield* Effect.acquireRelease(
    Effect.sync(() => window.setTimeout(() => Deferred.doneUnsafe(completed, Effect.void), milliseconds)),
    (timer) => Effect.sync(() => window.clearTimeout(timer)),
  );
  yield* Deferred.await(completed);
}));

/** Owns a surface's resources and waits without deferring synchronous host state. */
export class BrowserSurfaceScope {
  private owner = activeOwner;
  private readonly scope: Scope.Closeable;
  private get runner(): BoundaryRunner<never> {
    return this.owner?.runner ?? { run: runBoundary, start: startBoundary };
  }
  private closed = false;

  /** Whether this owner has released its resources. */
  public get isClosed(): boolean {
    return this.closed;
  }

  /** Binds admission to renderer shutdown as well as explicit surface disposal. */
  public constructor(parent?: BrowserSurfaceScope) {
    this.owner = parent?.owner ?? activeOwner;
    this.scope = parent ? Scope.forkUnsafe(parent.scope)
      : this.owner ? Scope.forkUnsafe(this.owner.scope) : Scope.makeUnsafe();
    if (!parent && !this.owner) pendingScopes.add(this);
    this.runner.start(Effect.addFinalizer(() => Effect.sync(() => {
      this.closed = true;
      pendingScopes.delete(this);
    })).pipe(Effect.provideService(Scope.Scope, this.scope)));
  }

  /** Acquires a synchronous resource and registers its release in this scope. */
  public acquire<A>(acquire: () => A, release: (resource: A) => void): A {
    if (this.closed) throw new Error("Browser surface scope is closed");
    const resource = acquire();
    this.runner.start(Effect.acquireRelease(
      Effect.succeed(resource),
      (value) => Effect.sync(() => release(value)),
    ).pipe(Effect.provideService(Scope.Scope, this.scope)));
    return resource;
  }

  /** Creates an independently disposable child for one generation or attachment. */
  public fork(): BrowserSurfaceScope {
    return new BrowserSurfaceScope(this);
  }

  /** Adopts hosts constructed during module loading into the renderer runtime. */
  public attach(owner: SurfaceWaitOwner): void {
    if (this.closed || this.owner) return;
    this.owner = owner;
    pendingScopes.delete(this);
    this.runner.start(Scope.addFinalizer(owner.scope, Scope.close(this.scope, Exit.void)));
  }

  /** Resolves false when the surface closes, without leaving its timer behind. */
  public sleep(milliseconds: number): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    return new Promise((resolve, reject) => {
      this.runner.start((this.owner?.wait ?? domWait)(milliseconds).pipe(
        Effect.onExit((exit) => Effect.sync(() => {
          if (Exit.isSuccess(exit)) resolve(true);
          else if (Cause.hasInterruptsOnly(exit.cause)) resolve(false);
          else reject(Cause.squash(exit.cause));
        })),
        Effect.forkIn(this.scope, { startImmediately: true }),
        Effect.flatMap(Fiber.join),
      ));
    });
  }

  /** Acquires a cancellable deadline within this surface's scope. */
  public deadline(milliseconds: number, onElapsed: () => void): () => void {
    if (this.closed) return () => undefined;
    const deadlineScope = Scope.forkUnsafe(this.scope);
    // A zero-delay task must still yield: TestClock.sleep(0) completes inline.
    const wait = this.owner && milliseconds === 0 ? Effect.yieldNow : (this.owner?.wait ?? domWait)(milliseconds);
    this.runner.start(wait.pipe(
      Effect.andThen(Effect.sync(onElapsed)),
      Effect.forkIn(deadlineScope, { startImmediately: true }),
      Effect.flatMap(Fiber.join),
    ));
    return () => { this.runner.start(Scope.close(deadlineScope, Exit.void)); };
  }

  /** Closes admission synchronously and interrupts every surface wait. */
  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.runner.start(Scope.close(this.scope, Exit.void));
  }
}

/** Compatibility name for callers that only need scoped waits. */
export { BrowserSurfaceScope as BrowserSurfaceWaits };

/** Renderer ownership of Browser hosts, native resources and surface waits. */
export class BrowserSurfaceWaitOwners extends Context.Service<BrowserSurfaceWaitOwners, SurfaceWaitOwner>()("mcode/web/BrowserSurfaceWaitOwners") {}

/** Composes lazy surface waits into the renderer's existing runtime. */
export function makeBrowserSurfaceHostLayer(runner: BoundaryRunner<never>) {
  return Layer.effect(BrowserSurfaceWaitOwners, Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope);
    const owner: SurfaceWaitOwner = { scope, runner, wait: Effect.sleep };
    activeOwner = owner;
    for (const pending of pendingScopes) pending.attach(owner);
    yield* Effect.addFinalizer(() => Effect.sync(() => {
      if (activeOwner === owner) activeOwner = undefined;
    }));
    return owner;
  }));
}
