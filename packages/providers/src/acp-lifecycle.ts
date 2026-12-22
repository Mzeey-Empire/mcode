import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Context, Effect, Exit, Fiber, Layer, Scope } from "effect";

/** Server-owned ACP resources, kept alive while Cursor and Devin output drains. */
export interface AcpLifecyclePort {
  readonly scope: Scope.Scope;
  readonly runner: BoundaryRunner<never>;
  /** Registers a provider facade's teardown with the owning scope. */
  readonly own: (shutdown: () => Promise<void>) => void;
  /** Joins provider teardown before releasing remaining ACP resources. */
  readonly close: () => Promise<void>;
}

/** Cursor and Devin's shared scoped lifecycle behind their provider facades. */
export class AcpLifecycle extends Context.Service<AcpLifecycle, AcpLifecyclePort>()("@mcode/providers/AcpLifecycle") {}

/** Composes ACP lifetimes into the server's single ManagedRuntime. */
export function makeAcpLifecycleLayer(): Layer.Layer<AcpLifecycle> {
  return Layer.effect(AcpLifecycle)(Effect.gen(function* () {
    const scope = yield* Scope.make();
    const shutdowns = new Set<() => Promise<void>>();
    let closing: Promise<void> | undefined;
    const owned = <A>(effect: Effect.Effect<A>) => Effect.withFiber((fiber) => {
      Fiber.runIn(fiber, scope);
      return effect;
    });
    const lifecycle: AcpLifecyclePort = {
      scope,
      // Runtime disposal interrupts request fibers before layers; accepted output must drain first.
      runner: {
        run: (effect) => runBoundary(owned(effect)),
        start: (effect) => startBoundary(owned(effect)),
      },
      own: (shutdown) => {
        if (closing) throw new Error("ACP lifecycle is closing");
        shutdowns.add(shutdown);
      },
      close: () => {
        closing ??= (async () => {
          const results = await Promise.allSettled([...shutdowns].map((shutdown) => shutdown()));
          try {
            await runBoundary(Scope.close(scope, Exit.void));
          } finally {
            shutdowns.clear();
          }
          const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
          if (failures.length > 0) throw new AggregateError(failures, "ACP lifecycle shutdown failed");
        })();
        return closing;
      },
    };
    yield* Effect.addFinalizer(() => Effect.promise(lifecycle.close));
    return lifecycle;
  }));
}
