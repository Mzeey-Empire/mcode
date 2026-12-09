import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Context, Data, Effect, Exit, Fiber, Layer, Scope } from "effect";
import type { PlanSaveVersion, PlanVersion } from "@mcode/contracts/models/plan";
import type { PlanSaveScheduler, PlanSaveSchedulerDeps } from "@/components/panels/plan/plan-save-scheduler";

class PlanSaveRequestFailed extends Data.TaggedError("PlanSaveRequestFailed")<{ readonly cause: unknown }> {}

/** A thread's saves outlive panel mounts, but cannot deliver after renderer shutdown. */
export interface PlanSaveSessionOwner {
  readonly closed: boolean;
  readonly untilSettled: (waiters: Set<() => void>) => Promise<void>;
  readonly delay: (milliseconds: number, work: () => void) => () => void;
  readonly save: (payload: PlanSaveVersion, saved: (version: PlanVersion) => void, failed: (cause: unknown) => void) => void;
}

/** Lazily acquires thread sessions without importing their stores into bootstrap. */
export interface PlanDraftSessionsControl {
  readonly closed: boolean;
  readonly implement: (program: (wait: (milliseconds: number) => Effect.Effect<void>) => Effect.Effect<void>) => Promise<void>;
  readonly subscribe: (install: () => () => void) => void;
  readonly showPanel: (show: () => () => void) => () => void;
  readonly scheduler: (threadId: string, create: () => PlanSaveScheduler) => PlanSaveScheduler;
  readonly openSaveSession: (deps: PlanSaveSchedulerDeps) => PlanSaveSessionOwner;
  readonly closeAdmission: () => void;
  readonly dispose: Effect.Effect<void>;
}

/** Owns plan-save timers, retries and response delivery for one renderer. */
export class PlanDraftSessions extends Context.Service<PlanDraftSessions, PlanDraftSessionsControl>()("mcode/web/PlanDraftSessions") {}

function timerWait(deps: Pick<PlanSaveSchedulerDeps, "setTimeout" | "clearTimeout">, milliseconds: number) {
  return Effect.scoped(Effect.gen(function* () {
    let finish = () => {};
    yield* Effect.acquireRelease(
      Effect.sync(() => deps.setTimeout(() => finish(), milliseconds)),
      (timer) => Effect.sync(() => deps.clearTimeout(timer)),
    );
    yield* Effect.callback<void>((resume) => { finish = () => resume(Effect.void); });
  }));
}

let activeSessions: PlanDraftSessionsControl | null = null;
const implementationSubscriptions = new Set<() => () => void>();

/** Registers the store bridge without loading stores into renderer bootstrap. */
export function registerPlanImplementationSubscription(install: () => () => void): void {
  implementationSubscriptions.add(install);
  activeSessions?.subscribe(install);
}

/** Uses the renderer service, with an owned scope for standalone scheduler consumers. */
export function planDraftSessions(): PlanDraftSessionsControl {
  if (!activeSessions) {
    const scope = Scope.makeUnsafe();
    activeSessions = makeControl(scope, { run: runBoundary, start: startBoundary });
    startBoundary(Scope.addFinalizer(scope, Effect.sync(activeSessions.closeAdmission)));
  }
  return activeSessions;
}

/** Composes with the existing renderer runtime; tests inject Effect.sleep. */
export function makePlanDraftSessionsLayer(
  runner: BoundaryRunner<never>,
  wait?: (milliseconds: number) => Effect.Effect<void>,
) {
  return Layer.effect(PlanDraftSessions, Effect.gen(function* () {
    if (activeSessions) yield* activeSessions.dispose;
    const scope = yield* Scope.fork(yield* Effect.scope);
    const control = makeControl(scope, runner, wait);
    activeSessions = control;
    yield* Effect.addFinalizer(() => Effect.sync(control.closeAdmission));
    return control;
  }));
}

function makeControl(
  scope: Scope.Closeable,
  runner: BoundaryRunner<never>,
  wait?: (milliseconds: number) => Effect.Effect<void>,
): PlanDraftSessionsControl {
  const schedulers = new Map<string, PlanSaveScheduler>();
  const subscriptions = new Set<() => () => void>();
  const interrupts = new Set<() => void>();
  let closed = false;
  const fork = (program: Effect.Effect<void>) => Effect.gen(function* () {
    let interrupt = () => {};
    const cancel = () => interrupt();
    interrupts.add(cancel);
    const fiber = yield* Effect.forkIn(program.pipe(
      Effect.ensuring(Effect.sync(() => { interrupts.delete(cancel); })),
    ), scope, { startImmediately: true });
    interrupt = () => fiber.interruptUnsafe();
    return fiber;
  });
  const start = (program: Effect.Effect<void>) => {
    let interrupt = () => {};
    if (!closed) runner.start(fork(program).pipe(Effect.map((fiber) => {
      interrupt = () => fiber.interruptUnsafe();
    })));
    return () => interrupt();
  };
  const closeAdmission = () => {
    closed = true;
    schedulers.clear();
    for (const interrupt of interrupts) interrupt();
  };
  const control: PlanDraftSessionsControl = {
    get closed() { return closed; },
    implement(program) {
      if (closed) return Promise.resolve();
      const replayWait = wait ?? ((milliseconds: number) => timerWait({ setTimeout, clearTimeout }, milliseconds));
      return runner.run(fork(program(replayWait)).pipe(Effect.flatMap(Fiber.join)));
    },
    subscribe(install) {
      if (closed || subscriptions.has(install)) return;
      subscriptions.add(install);
      start(Effect.scoped(Effect.gen(function* () {
        yield* Effect.acquireRelease(Effect.sync(install), (unsubscribe) => Effect.sync(unsubscribe));
        yield* Effect.never;
      })));
    },
    showPanel(show) {
      if (closed) return () => {};
      const panelScope = Scope.forkUnsafe(scope);
      runner.start(Effect.acquireRelease(Effect.sync(show), (hide) => Effect.sync(hide)).pipe(Effect.provideService(Scope.Scope, panelScope)));
      return () => { runner.start(Scope.close(panelScope, Exit.void)); };
    },
    scheduler(threadId, create) {
      const existing = schedulers.get(threadId);
      if (existing) return existing;
      const scheduler = create();
      if (!closed) schedulers.set(threadId, scheduler);
      return scheduler;
    },
    openSaveSession(deps) {
      return {
        get closed() { return closed; },
        untilSettled(waiters) {
          if (closed) return Promise.resolve();
          return new Promise<void>((resolve) => {
            start(Effect.callback<void>((resume) => {
              const settled = () => resume(Effect.void);
              waiters.add(settled);
              return Effect.sync(() => { waiters.delete(settled); });
            }).pipe(Effect.ensuring(Effect.sync(resolve))));
          });
        },
        delay(milliseconds, work) {
          if (closed) return () => {};
          return start((wait ? wait(milliseconds) : timerWait(deps, milliseconds)).pipe(
            Effect.andThen(Effect.sync(() => { if (!closed) work(); })),
          ));
        },
        save(payload, saved, failed) {
          start(Effect.tryPromise({ try: () => deps.save(payload), catch: (cause) => new PlanSaveRequestFailed({ cause }) }).pipe(
            Effect.andThen((version) => Effect.sync(() => { if (!closed) saved(version); })),
            Effect.catchTag("PlanSaveRequestFailed", (error) => Effect.sync(() => { if (!closed) failed(error.cause); })),
          ));
        },
      };
    },
    closeAdmission,
    dispose: Effect.sync(closeAdmission).pipe(Effect.andThen(Scope.close(scope, Exit.void))),
  };
  for (const install of implementationSubscriptions) control.subscribe(install);
  return control;
}
