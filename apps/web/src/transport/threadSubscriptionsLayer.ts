import type { BoundaryRunner } from "@mcode/shared/effect";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import type { ThreadSubscriptionOwner } from "@/features/conversation/subscriptions/threadSubscriptionReconciler";

type OwnerFactory = (
  scope: Scope.Closeable,
  runner: BoundaryRunner<never>,
  wait: (milliseconds: number) => Effect.Effect<void>,
  onClose: (owner: ThreadSubscriptionOwner) => void,
) => ThreadSubscriptionOwner;

/** Renderer shutdown closes admission before releasing mounted subscription owners. */
export interface ThreadSubscriptionsControl {
  readonly open: (createOwner: OwnerFactory) => ThreadSubscriptionOwner;
  readonly closeAdmission: () => void;
  readonly dispose: Effect.Effect<void>;
}

/** Owns subscription request scopes under the renderer's existing runtime. */
export class ThreadSubscriptions extends Context.Service<ThreadSubscriptions, ThreadSubscriptionsControl>()("mcode/web/ThreadSubscriptions") {}

let activeSubscriptions: ThreadSubscriptionsControl | null = null;

/** Returns the renderer owner without importing stores into transport bootstrap's dependency graph. */
export function activeThreadSubscriptions(): ThreadSubscriptionsControl | null {
  return activeSubscriptions;
}

/** Keeps existing DOM fake-timer consumers on a timer whose scope owns cancellation. */
export const subscriptionRetryWait = (milliseconds: number) => Effect.scoped(Effect.gen(function* () {
  let resumeWait = () => {};
  yield* Effect.acquireRelease(
    Effect.sync(() => setTimeout(() => resumeWait(), milliseconds)),
    (timer) => Effect.sync(() => clearTimeout(timer)),
  );
  yield* Effect.callback<void>((resume) => { resumeWait = () => resume(Effect.void); });
}));

/** Composes lazy mounted owners without loading conversation stores; tests inject Effect.sleep. */
export function makeThreadSubscriptionsLayer(runner: BoundaryRunner<never>, wait: (milliseconds: number) => Effect.Effect<void> = subscriptionRetryWait) {
  return Layer.effect(ThreadSubscriptions, Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope);
    const owners = new Set<ThreadSubscriptionOwner>();
    let closed = false;
    const closeAdmission = () => {
      closed = true;
      for (const owner of owners) owner.close();
    };
    const subscriptions: ThreadSubscriptionsControl = {
      open: (createOwner) => {
        const owner = createOwner(Scope.forkUnsafe(scope), runner, wait, (released) => owners.delete(released));
        if (closed) owner.close();
        else owners.add(owner);
        return owner;
      },
      closeAdmission,
      dispose: Scope.close(scope, Exit.void),
    };
    activeSubscriptions = subscriptions;
    yield* Scope.addFinalizer(scope, Effect.sync(() => { closed = true; }));
    yield* Effect.addFinalizer(() => Effect.sync(() => {
      if (activeSubscriptions === subscriptions) activeSubscriptions = null;
    }));
    return subscriptions;
  }));
}
