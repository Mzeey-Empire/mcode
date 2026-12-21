import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Context, Effect, Exit, Fiber, Layer, Scope } from "effect";

/** Server-owned OpenCode resources, kept alive while provider output drains. */
export interface OpenCodeLifecyclePort {
  readonly scope: Scope.Scope;
  readonly runner: BoundaryRunner<never>;
  /** Registers a provider facade's teardown with the owning scope. */
  readonly own: (shutdown: () => Promise<void>) => void;
  /** Joins provider teardown before releasing remaining OpenCode resources. */
  readonly close: () => Promise<void>;
}

/** OpenCode's scoped lifecycle behind its provider facade. */
export class OpenCodeLifecycle extends Context.Service<OpenCodeLifecycle, OpenCodeLifecyclePort>()("@mcode/providers/OpenCodeLifecycle") {}

/** Composes OpenCode lifetimes into the server's single ManagedRuntime. */
export function makeOpenCodeLifecycleLayer(): Layer.Layer<OpenCodeLifecycle> {
  return Layer.effect(OpenCodeLifecycle)(Effect.gen(function* () {
    const scope = yield* Scope.make();
    const shutdowns = new Set<() => Promise<void>>();
    let closing: Promise<void> | undefined;
    const owned = <A>(effect: Effect.Effect<A>) => Effect.withFiber((fiber) => {
      Fiber.runIn(fiber, scope);
      return effect;
    });
    const lifecycle: OpenCodeLifecyclePort = {
      scope,
      // Runtime disposal interrupts request fibers before layers; accepted output must drain first.
      runner: {
        run: (effect) => runBoundary(owned(effect)),
        start: (effect) => startBoundary(owned(effect)),
      },
      own: (shutdown) => {
        if (closing) throw new Error("OpenCode lifecycle is closing");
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
          if (failures.length > 0) throw new AggregateError(failures, "OpenCode lifecycle shutdown failed");
        })();
        return closing;
      },
    };
    yield* Effect.addFinalizer(() => Effect.promise(lifecycle.close));
    return lifecycle;
  }));
}
