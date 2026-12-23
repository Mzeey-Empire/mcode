import * as NodeChildProcess from "node:child_process";
import type { StdioSpawnRequest, StdioChild } from "@mcode/providers";
import { providerReplayMode } from "../../replay/provider-replay-runtime.js";
import { Cause, Clock, Context, Deferred, Duration, Effect, Exit, Fiber, Layer, Scope } from "effect";
import type { createClaudeProvider, createCodexProvider, createCopilotProvider, createCursorProvider, createDevinProvider, createOpenCodeProvider, NativeProviderEvents } from "@mcode/providers";
import type { BoundaryRunner } from "@mcode/shared/effect";
import type { ProviderId } from "@mcode/contracts/providers/interfaces";
import { ConfigService } from "../configuration/config-service.js";

type RegisteredNativeProvider = ReturnType<typeof createClaudeProvider | typeof createCodexProvider | typeof createCopilotProvider | typeof createCursorProvider | typeof createDevinProvider | typeof createOpenCodeProvider>;
type NativeShutdownFailure = Effect.Error<ReturnType<RegisteredNativeProvider["shutdown"]>>;

class ProviderResourceScope {
  readonly configuration = new ConfigService();
  private readonly nativeProviders = new Map<ProviderId, RegisteredNativeProvider>();

  readonly nativeRegistry = {
    resolve: (id: ProviderId): RegisteredNativeProvider => {
      const provider = this.nativeProviders.get(id);
      if (!provider) throw new Error(`No provider registered with id: ${id}`);
      return provider;
    },
    resolveAll: (): RegisteredNativeProvider[] => [...this.nativeProviders.values()],
    shutdown: (): Effect.Effect<void, NativeShutdownFailure> => Effect.gen({ self: this }, function* () {
      const results = yield* Effect.forEach(this.nativeProviders.values(), (provider) => {
        const shutdown: Effect.Effect<void, NativeShutdownFailure> = provider.shutdown();
        return Effect.exit(shutdown);
      }, { concurrency: "unbounded" });
      let failure: Cause.Cause<NativeShutdownFailure> = Cause.empty;
      for (const result of results) {
        if (Exit.isFailure(result)) failure = Cause.combine(failure, result.cause);
      }
      if (failure.reasons.length > 0) return yield* Effect.failCause(failure);
    }),
    subscribe: <Event extends keyof NativeProviderEvents>(id: ProviderId, event: Event, handler: (payload: NativeProviderEvents[Event]) => void): Effect.Effect<void, never, Scope.Scope> =>
      Effect.acquireRelease(
        Effect.sync(() => this.nativeRegistry.resolve(id).on(event, handler)),
        (release) => Effect.sync(release),
      ).pipe(Effect.asVoid),
  };

  constructor(private readonly scope: Scope.Scope, private readonly clock: Clock.Clock, private readonly nodeTimers = false) {}

  /** Construct and retain a native adapter in the provider lifetime. */
  register<Provider extends RegisteredNativeProvider>(create: () => Provider): Provider {
    const provider = create();
    this.registerNative(provider);
    return provider;
  }

  /** Register the single native adapter owned by the provider lifetime. */
  registerNative(provider: RegisteredNativeProvider): void {
    if (providerReplayMode === "replay" && provider.id !== "claude" && provider.id !== "codex") return;
    this.nativeProviders.set(provider.id, provider);
  }

  /** Prevent completed caches from admitting requests after their owner closes. */
  get closed(): boolean {
    return this.scope.state._tag === "Closed";
  }

  /** Run disposable provider work on the existing server runner. */
  run<A, E>(runner: BoundaryRunner<never>, task: Effect.Effect<A, E>): Promise<A> {
    return runner.run(Effect.flatMap(Effect.forkIn(task, this.scope, { startImmediately: true }), Fiber.await)).then((exit) => {
      if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
      return exit.value;
    });
  }

  /** Attach background callbacks to the provider lifetime without leaving a rejected Promise. */
  start(runner: BoundaryRunner<never>, task: Effect.Effect<unknown>): void {
    runner.start(Effect.forkIn(task, this.scope, { startImmediately: true }));
  }

  /** Retain SDK-spawned pipes until their provider owner closes. */
  spawnStdio(runner: BoundaryRunner<never>, request: StdioSpawnRequest): StdioChild {
    const scope = Scope.forkUnsafe(this.scope);
    let child!: NodeChildProcess.ChildProcessWithoutNullStreams;
    let spawnFailure: unknown;
    runner.start(Effect.acquireRelease(
      Effect.try({
        try: () => {
          child = NodeChildProcess.spawn(request.command, [...request.args], {
            shell: request.shell,
            cwd: request.cwd,
            env: request.env,
            signal: request.signal,
            windowsHide: true,
            stdio: ["pipe", "pipe", "pipe"],
          });
          return child;
        },
        catch: (cause) => cause,
      }),
      (process) => Effect.sync(() => {
        if (process.exitCode === null && process.signalCode === null) process.kill("SIGTERM");
      }),
    ).pipe(
      Scope.provide(scope),
      Effect.catch((cause) => Effect.sync(() => { spawnFailure = cause; })),
    ));
    const close = () => { runner.start(Scope.close(scope, Exit.void)); };
    if (spawnFailure) {
      close();
      throw spawnFailure;
    }
    child.once("close", close);
    return child;
  }

  /** Acquire a subscription and retain its release until the provider owner closes. */
  subscribe(runner: BoundaryRunner<never>, acquire: () => () => void): void {
    if (this.closed) return;
    runner.start(Effect.acquireRelease(Effect.sync(acquire), (release) => Effect.sync(release)).pipe(Scope.provide(this.scope)));
  }

  /** Release provider state when the provider layer closes. */
  onDispose(runner: BoundaryRunner<never>, release: () => void): void {
    runner.start(Scope.addFinalizer(this.scope, Effect.sync(release)));
  }

  /** Acquire a resource that can close early or with the provider owner. */
  acquire<A, E>(runner: BoundaryRunner<never>, acquire: Effect.Effect<A, E>, release: (value: A) => Effect.Effect<void>): Promise<{ value: A; close: () => Promise<void> }> {
    return this.run(runner, Effect.gen({ self: this }, function* () {
      if (this.closed) return yield* Effect.interrupt;
      const lifetime = yield* Scope.fork(this.scope);
      const value = yield* Effect.acquireRelease(acquire, release).pipe(Scope.provide(lifetime));
      return { value, close: () => runner.run(Scope.close(lifetime, Exit.void)) };
    }));
  }

  /** Preserve catalog refresh ordering while owning its queued immediate. */
  defer(): Effect.Effect<void> {
    return Effect.scoped(Effect.gen(function* () {
      const fired = Deferred.makeUnsafe<void>();
      yield* Effect.acquireRelease(
        Effect.sync(() => setImmediate(() => Deferred.doneUnsafe(fired, Effect.void))),
        (immediate) => Effect.sync(() => clearImmediate(immediate)),
      );
      yield* Deferred.await(fired);
    }));
  }

  /** Schedule a cancellable callback whose timer cannot outlive the provider layer. */
  schedule(runner: BoundaryRunner<never>, delay: number, callback: () => void): () => void {
    if (this.closed) return () => {};
    let active = true;
    const fire = () => {
      if (active && !this.closed) callback();
    };
    const task = this.nodeTimers
      ? Effect.scoped(Effect.gen(function* () {
        const fired = Deferred.makeUnsafe<void>();
        // Rate-limit callers advance Node timers synchronously, including the expiry notification.
        yield* Effect.acquireRelease(Effect.sync(() => {
          const timer = setTimeout(() => {
            fire();
            Deferred.doneUnsafe(fired, Effect.void);
          }, delay);
          timer.unref?.();
          return timer;
        }), (timer) => Effect.sync(() => clearTimeout(timer)));
        yield* Deferred.await(fired);
      }))
      : this.sleep(delay).pipe(Effect.andThen(Effect.sync(fire)));
    const stop = runner.start(Effect.scoped(Effect.gen({ self: this }, function* () {
      const fiber = yield* Effect.acquireRelease(
        Effect.forkIn(task, this.scope, { startImmediately: true }),
        Fiber.interrupt,
      );
      yield* Fiber.join(fiber);
    })));
    return () => {
      active = false;
      stop();
    };
  }

  /** Production uses the layer clock; direct callers retain their Node fake-timer seam. */
  sleep(delay: number): Effect.Effect<void> {
    if (!this.nodeTimers) return this.clock.sleep(Duration.millis(delay));
    return Effect.scoped(Effect.gen(function* () {
      const fired = Deferred.makeUnsafe<void>();
      // Existing feed callers fake Node timers, so own that same timer rather than replacing it.
      yield* Effect.acquireRelease(
        Effect.sync(() => setTimeout(() => Deferred.doneUnsafe(fired, Effect.void), delay)),
        (timer) => Effect.sync(() => clearTimeout(timer)),
      );
      yield* Deferred.await(fired);
    }));
  }
}

/** Owns disposable provider requests and deadlines on the server's existing runtime. */
export class ProviderResources extends Context.Service<ProviderResources, ProviderResourceScope>()("@mcode/server/ProviderResources") {
  /** Acquire the provider lifetime and its clock with the server layer. */
  static layer() {
    return Layer.effect(ProviderResources)(Effect.gen(function* () {
      return new ProviderResourceScope(yield* Effect.scope, yield* Clock.Clock);
    }));
  }

  /** Preserve isolated construction for direct callers and tests. */
  static make(): ProviderResourceScope {
    return new ProviderResourceScope(Scope.makeUnsafe(), Context.get(Context.empty(), Clock.Clock), true);
  }
}

/** Native adapter lookup and scoped notifications on the existing provider lifetime. */
export class NativeProviderRegistry extends Context.Service<NativeProviderRegistry, ProviderResourceScope["nativeRegistry"]>()("@mcode/server/NativeProviderRegistry") {
  /** Share the adapters acquired by ProviderResources without constructing another runtime. */
  static layer() {
    return Layer.effect(NativeProviderRegistry)(Effect.map(ProviderResources, (resources) => resources.nativeRegistry));
  }
}
