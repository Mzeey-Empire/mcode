import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Context, Effect, Exit, Fiber, Layer, Scope } from "effect";

/** Server-owned Copilot resources, kept alive while provider output drains. */
export interface CopilotLifecyclePort {
  readonly scope: Scope.Scope;
  readonly runner: BoundaryRunner<never>;
  /** Registers a provider facade's teardown with the owning scope. */
  readonly own: (shutdown: () => Promise<void>) => void;
  /** Joins provider teardown before releasing remaining Copilot resources. */
  readonly close: () => Promise<void>;
}

/** Copilot's scoped lifecycle behind its provider facade. */
export class CopilotLifecycle extends Context.Service<CopilotLifecycle, CopilotLifecyclePort>()("@mcode/providers/CopilotLifecycle") {}

/** Composes Copilot lifetimes into the server's single ManagedRuntime. */
export function makeCopilotLifecycleLayer(): Layer.Layer<CopilotLifecycle> {
  return Layer.effect(CopilotLifecycle)(Effect.gen(function* () {
    const scope = yield* Scope.make();
    const shutdowns = new Set<() => Promise<void>>();
    let closing: Promise<void> | undefined;
    const owned = <A>(effect: Effect.Effect<A>) => Effect.withFiber((fiber) => {
      Fiber.runIn(fiber, scope);
      return effect;
    });
    const lifecycle: CopilotLifecyclePort = {
      scope,
      // Runtime disposal interrupts request fibers before layers; accepted output must drain first.
      runner: {
        run: (effect) => runBoundary(owned(effect)),
        start: (effect) => startBoundary(owned(effect)),
      },
      own: (shutdown) => {
        if (closing) throw new Error("Copilot lifecycle is closing");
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
          if (failures.length > 0) throw new AggregateError(failures, "Copilot lifecycle shutdown failed");
        })();
        return closing;
      },
    };
    yield* Effect.addFinalizer(() => Effect.promise(lifecycle.close));
    return lifecycle;
  }));
}
