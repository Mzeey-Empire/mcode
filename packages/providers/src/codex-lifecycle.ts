import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Context, Effect, Exit, Fiber, Layer, Scope } from "effect";

/** Server-owned Codex resources, kept alive while provider output drains. */
export interface CodexLifecyclePort {
  readonly scope: Scope.Scope;
  readonly runner: BoundaryRunner<never>;
  /** Registers the provider facade's existing teardown with the owning scope. */
  readonly own: (shutdown: () => Promise<void>) => void;
  /** Joins provider teardown before releasing remaining session resources. */
  readonly close: () => Promise<void>;
}

/** Codex's scoped lifecycle behind its Promise/event provider facade. */
export class CodexLifecycle extends Context.Service<CodexLifecycle, CodexLifecyclePort>()("@mcode/providers/CodexLifecycle") {}

/** Composes Codex lifetimes into the server's single ManagedRuntime. */
export function makeCodexLifecycleLayer(): Layer.Layer<CodexLifecycle> {
  return Layer.effect(CodexLifecycle)(Effect.gen(function* () {
    const scope = yield* Scope.make();
    const shutdowns = new Set<() => Promise<void>>();
    let closing: Promise<void> | undefined;
    const owned = <A>(effect: Effect.Effect<A>) => Effect.withFiber((fiber) => {
      Fiber.runIn(fiber, scope);
      return effect;
    });
    const lifecycle: CodexLifecyclePort = {
      scope,
      // ManagedRuntime interrupts its request fibers before releasing layers. These fibers belong
      // to the layer's scope instead, so queued receipts can still finish during its finalizer.
      runner: {
        run: (effect) => runBoundary(owned(effect)),
        start: (effect) => startBoundary(owned(effect)),
      },
      own: (shutdown) => {
        if (closing) throw new Error("Codex lifecycle is closing");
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
          if (failures.length > 0) throw new AggregateError(failures, "Codex lifecycle shutdown failed");
        })();
        return closing;
      },
    };
    yield* Effect.addFinalizer(() => Effect.promise(lifecycle.close));
    return lifecycle;
  }));
}
