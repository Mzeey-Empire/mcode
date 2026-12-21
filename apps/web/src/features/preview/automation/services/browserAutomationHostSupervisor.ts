import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Cause, Clock, Data, Effect, Exit, Fiber, Scope } from "effect";
import { ownBrowserRequestWaits } from "./browserAutomationRequestWait";

class HostRegistrationFailed extends Data.TaggedError("HostRegistrationFailed")<{ readonly cause: unknown }> {}
class HeartbeatRejected extends Data.TaggedError("HeartbeatRejected")<{ readonly cause: unknown }> {}
class RequestDispatchFailed extends Data.TaggedError("RequestDispatchFailed")<{ readonly cause: unknown }> {}

/** An incoming request belongs to a lease the host no longer owns. */
export class StaleLease extends Data.TaggedError("StaleLease") {}

/** A browser target cannot be allocated or described. */
export class TargetUnavailable extends Data.TaggedError("TargetUnavailable")<{ readonly cause: unknown }> {}

/** Bootstrap or target discovery exceeded the broker's deadline. */
export class DeadlineExceeded extends Data.TaggedError("DeadlineExceeded") {}

/** Retains existing DOM fake timers while the owning scope cancels the wait. */
export const browserHostWait = (milliseconds: number) => Effect.scoped(Effect.gen(function* () {
  let finish = () => {};
  yield* Effect.acquireRelease(
    Effect.sync(() => setTimeout(() => finish(), milliseconds)),
    (timer) => Effect.sync(() => clearTimeout(timer)),
  );
  yield* Effect.callback<void>((resume) => { finish = () => resume(Effect.void); });
}));

/** One generation-bound Browser host lease. */
export interface BrowserAutomationHostLease {
  readonly hostId: string;
  readonly generation: number;
  readonly desktopInstanceId: string;
  readonly epoch: number;
}

/** Checks request admission synchronously before any request work can start. */
export function checkBrowserAutomationHostLease(lease: BrowserAutomationHostLease | null, hostId: unknown, generation: unknown): BrowserAutomationHostLease | StaleLease {
  return lease && hostId === lease.hostId && generation === lease.generation ? lease : new StaleLease();
}

interface BrowserAutomationHostRegistrationResult {
  readonly hostId: string;
  readonly generation: number;
  readonly desktopInstanceId: string;
}

/** Broker operations and external heartbeat delivery for one mounted host. */
export interface BrowserAutomationHostSupervisorOptions {
  readonly register: (epoch: number) => Promise<BrowserAutomationHostRegistrationResult>;
  readonly heartbeat: (lease: BrowserAutomationHostLease) => Promise<void>;
  readonly onLeaseChanged: (lease: BrowserAutomationHostLease | null) => void;
  readonly retryDelayMs: number;
  readonly subscribeHeartbeat?: (pulse: () => void) => () => void;
  readonly webHeartbeat?: boolean;
}

/** Scoped execution supplied by the renderer's single runtime. */
export interface BrowserAutomationHostLifetime {
  readonly scope: Scope.Scope;
  readonly runner: BoundaryRunner<never>;
  readonly wait: (milliseconds: number) => Effect.Effect<void>;
  readonly onStop: () => void;
}

/** A target session retained until its target or host lease closes. */
export interface BrowserAutomationRequestTarget {
  readonly key: string;
  readonly releaseSession: () => void;
}

/** Owns Browser host registration, heartbeat recovery, and retry serialization. */
export class BrowserAutomationHostSupervisor {
  private lease: BrowserAutomationHostLease | null = null;
  private registration: Promise<void> | null = null;
  private cancelRetry: (() => void) | null = null;
  private unsubscribeHeartbeat: (() => void) | null = null;
  private readonly scope: Scope.Closeable;
  private leaseScope: Scope.Closeable | null = null;
  private readonly targets = new Map<string, Scope.Closeable>();
  private readonly requests = new Map<string, {
    readonly scope: Scope.Closeable;
    readonly controller: AbortController;
    target?: { readonly key: string; readonly scope: Scope.Closeable };
  }>();
  private readonly runner: BoundaryRunner<never>;
  private readonly wait: (milliseconds: number) => Effect.Effect<void>;
  private readonly onStop: () => void;
  private epoch = 0;
  private stopped = true;

  constructor(private readonly options: BrowserAutomationHostSupervisorOptions, lifetime?: BrowserAutomationHostLifetime) {
    this.scope = lifetime ? Scope.forkUnsafe(lifetime.scope) : Scope.makeUnsafe();
    this.runner = lifetime?.runner ?? { run: runBoundary, start: startBoundary };
    this.wait = lifetime?.wait ?? browserHostWait;
    this.onStop = lifetime?.onStop ?? (() => {});
    this.runner.start(Effect.addFinalizer(() => Effect.sync(() => this.closeAdmission())).pipe(Effect.provideService(Scope.Scope, this.scope)));
  }

  /** Returns the active generation-bound lease, if registration has completed. */
  get currentLease(): BrowserAutomationHostLease | null {
    return this.lease;
  }

  /** Reserves a correlation before starting dispatch in the current lease scope. */
  startRequest(
    lease: BrowserAutomationHostLease,
    key: string,
    controller: AbortController,
    dispatch: () => Promise<void> | Effect.Effect<void>,
    cleanup: () => void,
    target?: BrowserAutomationRequestTarget,
  ): boolean {
    if (this.stopped || this.lease !== lease || !this.leaseScope || this.requests.has(key)) return false;
    const owner = target ? { key: target.key, scope: this.targetScope(target, this.leaseScope) } : undefined;
    const request = { scope: Scope.forkUnsafe(owner?.scope ?? this.leaseScope), controller, target: owner };
    const releaseWaits = ownBrowserRequestWaits(controller.signal, { scope: request.scope, targetScope: () => request.target?.scope ?? request.scope, runner: this.runner, wait: this.wait });
    this.requests.set(key, request);
    this.runner.start(Scope.addFinalizer(request.scope, Effect.sync(() => {
      controller.abort(new Error("Browser request scope closed"));
      releaseWaits();
      cleanup();
      if (this.requests.get(key) === request) this.requests.delete(key);
    })));
    const operation = Effect.try({
      try: dispatch,
      catch: (cause) => new RequestDispatchFailed({ cause }),
    }).pipe(
      Effect.flatMap((work) => Effect.isEffect(work) ? work : Effect.tryPromise({
        try: () => work,
        catch: (cause) => new RequestDispatchFailed({ cause }),
      })),
      Effect.catchTags({ RequestDispatchFailed: () => Effect.void }),
    );
    this.runner.start(operation.pipe(
      Effect.forkIn(request.scope, { startImmediately: true }),
      Effect.flatMap(Fiber.await),
      Effect.andThen(Scope.close(request.scope, Exit.void)),
    ));
    return true;
  }

  /** Transfers a discovering bootstrap's lifetime to its resolved target. */
  bindRequestTarget(lease: BrowserAutomationHostLease, key: string, target: BrowserAutomationRequestTarget): boolean {
    const request = this.requests.get(key);
    if (!request || this.lease !== lease || !this.leaseScope || request.target) return false;
    const scope = this.targetScope(target, this.leaseScope);
    request.target = { key: target.key, scope };
    this.runner.start(Scope.addFinalizer(scope, Scope.close(request.scope, Exit.void)));
    return true;
  }

  /** Polls target discovery using this host's scoped clock or DOM timer adapter. */
  discoverTarget<A>(inspect: () => Promise<A | null>): Effect.Effect<A, TargetUnavailable> {
    return Effect.gen({ self: this }, function* () {
      while (true) {
        const target = yield* Effect.tryPromise({ try: inspect, catch: (cause) => new TargetUnavailable({ cause }) });
        if (target !== null) return target;
        yield* this.wait(50);
      }
    });
  }

  /** Keeps absolute broker deadlines in the same clock domain as discovery. */
  withDeadline<A, E>(deadline: number, operation: Effect.Effect<A, E>): Effect.Effect<A, E | DeadlineExceeded> {
    return Effect.gen({ self: this }, function* () {
      const remaining = Math.max(1, deadline - (yield* Clock.currentTimeMillis));
      return yield* Effect.raceFirst(operation, this.wait(remaining).pipe(Effect.andThen(Effect.fail(new DeadlineExceeded()))));
    });
  }

  /** Closes one target's admission, requests and retained session. */
  closeTarget(key: string): void {
    const scope = this.targets.get(key);
    if (!scope) return;
    this.targets.delete(key);
    for (const request of this.requests.values()) {
      if (request.target?.scope === scope) request.controller.abort(new Error("Browser target scope closed"));
    }
    this.runner.start(Scope.close(scope, Exit.void));
  }

  private targetScope(target: BrowserAutomationRequestTarget, leaseScope: Scope.Closeable): Scope.Closeable {
    const existing = this.targets.get(target.key);
    if (existing) return existing;
    const scope = Scope.forkUnsafe(leaseScope);
    this.targets.set(target.key, scope);
    this.runner.start(Scope.addFinalizer(scope, Effect.sync(() => {
      target.releaseSession();
      if (this.targets.get(target.key) === scope) this.targets.delete(target.key);
    })));
    return scope;
  }

  /** Ends only the exact request correlation selected by the host event handler. */
  cancelRequest(key: string): void {
    const request = this.requests.get(key);
    if (!request) return;
    request.controller.abort(new Error("Browser operation was cancelled"));
    this.runner.start(Scope.close(request.scope, Exit.void));
  }

  /** Distinguishes scope cancellation from target invalidation that needs a stale response. */
  hasRequest(lease: BrowserAutomationHostLease, key: string): boolean {
    const request = this.requests.get(key);
    return this.lease === lease && request !== undefined &&
      (request.target === undefined || this.targets.get(request.target.key) === request.target.scope);
  }

  /** Starts registration and resolves after the current attempt settles. */
  start(): Promise<void> {
    if (this.scope.state._tag === "Closed") return Promise.resolve();
    if (this.stopped) {
      this.runner.start(Effect.acquireRelease(Effect.sync(() => {
        const unsubscribe = this.options.subscribeHeartbeat?.(() => { void this.pulse(); }) ?? (() => {});
        let released = false;
        const release = () => { if (!released) { released = true; unsubscribe(); } };
        this.unsubscribeHeartbeat = release;
        return release;
      }), (release) => Effect.sync(release)).pipe(Effect.provideService(Scope.Scope, this.scope)));
      if (this.options.webHeartbeat) {
        this.launch(Effect.forever(this.wait(10_000).pipe(Effect.andThen(Effect.sync(() => { void this.pulse(); })))));
      }
    }
    this.stopped = false;
    return this.ensureRegistered();
  }

  /** Sends one heartbeat or replaces the lease when the broker rejects it. */
  async pulse(): Promise<void> {
    if (this.stopped) return;
    const lease = this.lease;
    if (!lease) {
      await this.ensureRegistered();
      return;
    }
    const heartbeat = Effect.tryPromise({ try: () => this.options.heartbeat(lease), catch: (cause) => new HeartbeatRejected({ cause }) }).pipe(
      Effect.catchTags({ HeartbeatRejected: () => Effect.promise(async () => {
        if (this.stopped || this.lease !== lease) return;
        this.replaceLease(null);
        await this.ensureRegistered();
      }) }),
    );
    await this.run(heartbeat);
  }

  /** Stops recovery and ignores any registration that completes later. */
  stop(): void {
    this.closeAdmission();
    this.runner.start(Scope.close(this.scope, Exit.void));
  }

  private closeAdmission(): void {
    this.stopped = true;
    this.epoch += 1;
    this.lease = null;
    this.unsubscribeHeartbeat?.();
    this.unsubscribeHeartbeat = null;
    this.cancelRetry?.();
    this.cancelRetry = null;
    this.onStop();
  }

  private replaceLease(lease: BrowserAutomationHostLease | null): void {
    // Old bootstrap finalizers may await UI cleanup after the new lease is admitted.
    this.targets.clear();
    if (this.leaseScope) this.runner.start(Scope.close(this.leaseScope, Exit.void));
    this.leaseScope = lease ? Scope.forkUnsafe(this.scope) : null;
    this.lease = lease;
    this.options.onLeaseChanged(lease);
  }

  private run(program: Effect.Effect<void>): Promise<void> {
    // Runtime disposal interrupts its own waiters as well as the scoped work.
    return this.runner.run(program.pipe(Effect.forkIn(this.scope, { startImmediately: true })))
      .then((fiber) => runBoundary(Fiber.await(fiber).pipe(Effect.flatMap((exit) => {
        if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return Effect.void;
        return Effect.failCause(exit.cause);
      }))));
  }

  private launch(program: Effect.Effect<void>): () => void {
    let cancel = () => {};
    this.runner.start(program.pipe(Effect.forkIn(this.scope, { startImmediately: true }), Effect.tap((fiber) => Effect.sync(() => { cancel = () => fiber.interruptUnsafe(); }))));
    return () => cancel();
  }

  private ensureRegistered(): Promise<void> {
    if (this.stopped || this.lease) return Promise.resolve();
    if (this.registration) return this.registration;
    this.cancelRetry?.();
    this.cancelRetry = null;
    const epoch = ++this.epoch;
    const registration = this.run(Effect.tryPromise({
      try: () => this.options.register(epoch),
      catch: (cause) => new HostRegistrationFailed({ cause }),
    }).pipe(
      Effect.flatMap((result) => Effect.sync(() => {
        if (this.stopped || this.epoch !== epoch) return;
        this.replaceLease({ ...result, epoch });
      })),
      Effect.catchTags({ HostRegistrationFailed: () => Effect.sync(() => {
        if (this.stopped || this.epoch !== epoch) return;
        this.cancelRetry = this.launch(this.wait(this.options.retryDelayMs).pipe(Effect.andThen(Effect.promise(() => {
          this.cancelRetry = null;
          return this.ensureRegistered();
        }))));
      }) }),
    )).finally(() => {
      if (this.registration !== registration) return;
      this.registration = null;
      if (this.options.webHeartbeat && this.lease) void this.pulse();
    });
    this.registration = registration;
    return registration;
  }
}
