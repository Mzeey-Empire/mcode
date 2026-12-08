import { runBoundary } from "@mcode/shared/effect";
import { Cause, Clock, Context, Effect, Exit, Fiber, Layer, type Scope } from "effect";

type PollingOwner =
  | { readonly kind: "standalone" }
  | { readonly kind: "scoped"; readonly context: Context.Context<never>; readonly scope: Scope.Scope; readonly clock: Clock.Clock };

/** Shares containment delays between Promise callers and the server runtime's scope. */
export class ContainmentPolling {
  private owner: PollingOwner = { kind: "standalone" };

  /** Acquires the process-local facade without changing synchronous job assignment. */
  static layer(polling = sharedContainmentPolling()) {
    return Layer.effect(ContainmentPollingEffects)(Effect.gen(function* () {
      const context = yield* Effect.context();
      const scope = yield* Effect.scope;
      const clock = yield* Clock.Clock;
      return yield* Effect.acquireRelease(
        Effect.sync(() => {
          polling.owner = { kind: "scoped", context, scope, clock };
          return polling;
        }),
        () => Effect.sync(() => { polling.owner = { kind: "standalone" }; }),
      );
    }));
  }

  /** Reads the same clock that drives containment delays. */
  readonly now = (): number => this.owner.kind === "scoped"
    ? this.owner.clock.currentTimeMillisUnsafe()
    : Date.now();

  /** Keeps kill escalation running when its runtime releases the Effect clock. */
  readonly sleep = (ms: number): Promise<void> => {
    const owner = this.owner;
    // The separate PTY host has not migrated to the server runtime.
    if (owner.kind === "standalone") return new Promise((resolve) => setTimeout(resolve, ms));
    const deadline = owner.clock.currentTimeMillisUnsafe() + ms;
    let remainingMs = ms;
    return runBoundary(Effect.sleep(ms).pipe(
      // Snapshot the remaining delay before the scoped clock is released.
      Effect.onInterrupt(() => Effect.sync(() => {
        remainingMs = Math.max(0, deadline - owner.clock.currentTimeMillisUnsafe());
      })),
      Effect.forkIn(owner.scope, { startImmediately: true }),
      Effect.flatMap(Fiber.await),
      Effect.flatMap((exit) => Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
        ? Effect.succeed(remainingMs)
        : Effect.as(exit, undefined)),
      Effect.provide(owner.context),
    )).then((remaining) => remaining === undefined
      ? undefined
      : new Promise<void>((resolve) => setTimeout(resolve, remaining)));
  };
}

/** The containment clock shared by Effect services and existing Promise callers. */
export class ContainmentPollingEffects extends Context.Service<ContainmentPollingEffects, ContainmentPolling>()("@mcode/server/ContainmentPolling") {}

let sharedPolling: ContainmentPolling | undefined;

/** Returns one facade per process, including unmigrated isolated PTY hosts. */
export function sharedContainmentPolling(): ContainmentPolling {
  sharedPolling ??= new ContainmentPolling();
  return sharedPolling;
}
