import type { LaunchFailure } from "@mcode/contracts/launch";
import type { BoundaryRunner } from "@mcode/shared/effect";
import { Context, Effect, Exit, Fiber, Layer, Scope } from "effect";
import { LaunchConnection } from "./launch-connection.js";
import { LaunchController, type LaunchControllerOptions } from "./launch-controller.js";
import { LaunchFixDriver } from "./launch-fix.js";
import type { LaunchEvent } from "./launch-state.js";

/** Native launch operations supplied after Electron is ready. */
export interface DesktopLaunchOptions extends Omit<LaunchControllerOptions, "showCard" | "closeCard" | "schedule"> {
  showCard(isReady: () => boolean): void;
  closeCard(): void;
  connect(): Promise<number>;
  retryStart(): void;
  classifyFailure(error: unknown): LaunchFailure;
  observeStartup(listener: (event: LaunchEvent) => void): () => void;
  updates: ConstructorParameters<typeof LaunchFixDriver>[1];
  registerIpc?(session: DesktopLaunchSession): () => void;
}

/** Launch facade whose callbacks and work end with the desktop runtime. */
export interface DesktopLaunchSession {
  readonly controller: LaunchController;
  readonly connect: Effect.Effect<number>;
  readonly retry: () => void;
  readonly installUpdate: Effect.Effect<void>;
}

/** Owns the launch card and each successive connection attempt in the existing runtime. */
export class DesktopLaunch extends Context.Service<DesktopLaunch, {
  readonly open: (options: DesktopLaunchOptions, runner: BoundaryRunner<never>) => Effect.Effect<DesktopLaunchSession>;
}>()("@mcode/desktop/DesktopLaunch") {}

/** Compose launch ownership beside the other desktop services. */
export const DesktopLaunchLive = Layer.effect(DesktopLaunch)(Effect.gen(function* () {
  const lifetime = yield* Scope.make();
  yield* Effect.addFinalizer((exit) => Scope.close(lifetime, exit));
  return {
    open: (options: DesktopLaunchOptions, runner: BoundaryRunner<never>) => Effect.gen(function* () {
      const scope = yield* Scope.fork(lifetime);
      let attempt = yield* Scope.fork(scope);
      let disposed = false;
      let closingCard = false;
      let fix: LaunchFixDriver;
      function owned<A, E>(work: Effect.Effect<A, E>, owner = attempt): Effect.Effect<A, E> {
        return Effect.gen(function* () {
          const fiber = yield* Effect.forkIn(work, owner, { startImmediately: true });
          return yield* Fiber.join(fiber).pipe(Effect.ensuring(Fiber.interrupt(fiber)));
        });
      }
      const attemptRunner: BoundaryRunner<never> = {
        run: (work) => runner.run(owned(work)),
        start: (work) => runner.start(owned(work)),
      };
      const controller = new LaunchController({
        ...options,
        // Preserve synchronous fake-timer timing and Date.now's matching clock.
        schedule: (callback, milliseconds) => attemptRunner.start(Effect.scoped(Effect.gen(function* () {
          yield* Effect.acquireRelease(
            Effect.sync(() => setTimeout(callback, milliseconds)),
            (timer) => Effect.sync(() => clearTimeout(timer)),
          );
          yield* Effect.never;
        }))),
        showCard: () => options.showCard(() => disposed || closingCard || controller.isReady()),
        closeCard: () => {
          attemptRunner.start(Effect.gen(function* () {
            yield* Effect.sleep(120);
            closingCard = true;
            options.closeCard();
          }));
        },
        publish: (state) => { options.publish(state); fix?.observe(state); },
      });
      fix = new LaunchFixDriver(controller, options.updates, attemptRunner);
      yield* Scope.addFinalizer(scope, Effect.sync(() => {
        disposed = true;
        controller.dispose();
        closingCard = true;
        options.closeCard();
      }));
      let stopObserving = () => {};
      const connection = new LaunchConnection({
        connect: () => options.connect(),
        retryStart: () => { controller.dispatch({ type: "retry" }); options.retryStart(); },
        failed: (error) => controller.dispatch({ type: "failed", failure: options.classifyFailure(error) }),
        beforeAttempt: (retry) => Effect.gen(function* () {
          if (retry) {
            controller.cancelTimers();
            yield* Scope.close(attempt, Exit.void);
            attempt = yield* Scope.fork(scope);
            fix = new LaunchFixDriver(controller, options.updates, attemptRunner);
          }
          stopObserving = yield* Effect.acquireRelease(
            Effect.sync(() => {
              let active = true;
              const stop = options.observeStartup((event) => { if (active && !disposed) controller.dispatch(event); });
              return () => { if (active) { active = false; stop(); } };
            }),
            (stop) => Effect.sync(stop),
          ).pipe(Scope.provide(attempt));
        }),
      });
      const session: DesktopLaunchSession = {
        controller,
        connect: owned(connection.connectEffect().pipe(Effect.tap(() => Effect.sync(() => {
          controller.dispatch({ type: "ready" });
          stopObserving();
        }))), scope),
        retry: () => { if (!disposed) connection.retry(); },
        installUpdate: Effect.suspend(() => owned(Effect.promise(() => fix.installUpdate()))),
      };
      if (options.registerIpc) yield* Effect.acquireRelease(
        Effect.sync(() => options.registerIpc?.(session)),
        (release) => Effect.sync(() => release?.()),
      ).pipe(Scope.provide(scope));
      return session;
    }),
  };
}));
