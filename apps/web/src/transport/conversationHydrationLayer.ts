import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Context, Data, Effect, Exit, Layer, Scope } from "effect";
import type { DeferredWorkHandle, DeferredWorkOptions } from "@/features/conversation/hydration/deferred-work";
import type { PrefetchPriority } from "@/features/conversation/hydration/prefetch-scheduler";

class HydrationRequestFailed extends Data.TaggedError("HydrationRequestFailed")<{ readonly cause: unknown }> {}

/** A hydrator's requests, waits and retirement work share one releasable lifetime. */
export interface ConversationHydratorOwner {
  readonly closed: boolean;
  readonly run: <A>(request: () => Promise<A>, apply: (value: A) => void, failed?: (cause: unknown) => void) => Promise<void>;
  readonly wait: (waiters: Set<() => void>, milliseconds: number) => Promise<void>;
  readonly delay: (milliseconds: number, work: () => void) => () => void;
  readonly retireAfterPaint: (work: () => void) => void;
  readonly defer: (work: () => void, options?: DeferredWorkOptions) => DeferredWorkHandle;
  readonly close: () => void;
}

interface PrefetchRequest {
  readonly threadId: string;
  readonly run: () => Promise<void>;
  priority: PrefetchPriority;
  readonly sequence: number;
  consumers: number;
  active: boolean;
}

/** One adjacent-prefetch activation, independently releasable on selection cleanup. */
export interface ConversationPrefetchOwner {
  readonly enqueue: (threadId: string, run: () => Promise<void>) => void;
  readonly close: () => void;
}

/** Synchronous scheduler admission backed by the renderer's Effect scope. */
export interface ConversationHydrationControl {
  readonly enqueue: (threadId: string, run: () => Promise<void>, priority?: PrefetchPriority) => () => void;
  readonly isPending: (threadId: string) => boolean;
  readonly scheduleHover: (work: () => () => void) => void;
  readonly cancelHover: () => void;
  readonly defer: (work: () => void, options?: DeferredWorkOptions) => DeferredWorkHandle;
  readonly openPrefetchOwner: () => ConversationPrefetchOwner;
  readonly openHydratorOwner: () => ConversationHydratorOwner;
  readonly resetQueued: () => void;
  readonly closeAdmission: () => void;
  readonly dispose: Effect.Effect<void>;
}

/** Owns speculative conversation scheduling without importing stores into bootstrap. */
export class ConversationHydration extends Context.Service<ConversationHydration, ConversationHydrationControl>()("mcode/web/ConversationHydration") {}

/** Keeps existing fake DOM timers while the waiting fiber owns timer release. */
export const hydrationWait = (milliseconds: number) => Effect.scoped(Effect.gen(function* () {
  let finish = () => {};
  yield* Effect.acquireRelease(
    Effect.sync(() => setTimeout(() => finish(), milliseconds)),
    (timer) => Effect.sync(() => clearTimeout(timer)),
  );
  yield* Effect.callback<void>((resume) => { finish = () => resume(Effect.void); });
}));

const nextFrame = Effect.scoped(Effect.gen(function* () {
  let finish = () => {};
  yield* Effect.acquireRelease(
    Effect.sync(() => globalThis.requestAnimationFrame(() => finish())),
    (frame) => Effect.sync(() => globalThis.cancelAnimationFrame?.(frame)),
  );
  yield* Effect.callback<void>((resume) => { finish = () => resume(Effect.void); });
}));

let activeHydration: ConversationHydrationControl | null = null;

/** Uses the renderer service, with a service-free scope for standalone scheduler consumers. */
export function conversationHydration(): ConversationHydrationControl {
  if (!activeHydration) {
    const scope = Scope.makeUnsafe();
    activeHydration = makeControl(scope, { run: runBoundary, start: startBoundary }, hydrationWait);
    startBoundary(Scope.addFinalizer(scope, Effect.sync(activeHydration.closeAdmission)));
  }
  return activeHydration;
}

/** Adds lazy conversation resources to the existing runtime; tests inject Effect.sleep. */
export function makeConversationHydrationLayer(
  runner: BoundaryRunner<never>,
  wait: (milliseconds: number) => Effect.Effect<void> = hydrationWait,
) {
  return Layer.effect(ConversationHydration, Effect.gen(function* () {
    if (activeHydration) yield* activeHydration.dispose;
    const scope = yield* Scope.fork(yield* Effect.scope);
    const control = makeControl(scope, runner, wait);
    activeHydration = control;
    // Admission closes before the child scope interrupts its pending operations.
    yield* Effect.addFinalizer(() => Effect.sync(control.closeAdmission));
    return control;
  }));
}

function makeControl(
  scope: Scope.Closeable,
  runner: BoundaryRunner<never>,
  wait: (milliseconds: number) => Effect.Effect<void>,
): ConversationHydrationControl {
  const requests = new Map<string, PrefetchRequest>();
  const queue: PrefetchRequest[] = [];
  const deferredCancels = new Set<() => void>();
  const ownerCloses = new Set<() => void>();
  let activeCount = 0;
  let nextSequence = 0;
  let closed = false;
  let hoverCancel: (() => void) | undefined;
  let hoverRequestCancel: (() => void) | undefined;

  const start = (program: Effect.Effect<void>, ownerScope = scope) => {
    let interrupt = () => {};
    runner.start(Effect.gen(function* () {
      const fiber = yield* Effect.forkIn(program, ownerScope, { startImmediately: true });
      interrupt = () => fiber.interruptUnsafe();
    }));
    return () => interrupt();
  };

  const pump = () => {
    while (!closed && activeCount < 2) {
      const nextIndex = queue.reduce((bestIndex, request, index) => {
        if (request.consumers === 0) return bestIndex;
        const best = queue[bestIndex];
        if (!best) return index;
        if (request.priority !== best.priority) return request.priority === "interactive" ? index : bestIndex;
        return request.sequence < best.sequence ? index : bestIndex;
      }, -1);
      if (nextIndex < 0) { queue.length = 0; return; }
      const [request] = queue.splice(nextIndex, 1);
      if (!request) continue;
      request.active = true;
      activeCount++;
      start(Effect.tryPromise({
        try: request.run,
        catch: (cause) => new HydrationRequestFailed({ cause }),
      }).pipe(
        // Speculative failures leave today's hydration load state unchanged.
        Effect.catchTag("HydrationRequestFailed", () => Effect.void),
        Effect.andThen(Effect.sync(() => {
          if (closed) return;
          activeCount--;
          requests.delete(request.threadId);
          pump();
        })),
      ));
    }
  };

  const cancelHover = () => {
    hoverCancel?.();
    hoverCancel = undefined;
    hoverRequestCancel?.();
    hoverRequestCancel = undefined;
  };
  const resetQueued = () => {
    cancelHover();
    queue.length = 0;
    for (const [threadId, request] of requests) {
      if (!request.active) requests.delete(threadId);
    }
  };
  const closeAdmission = () => {
    if (closed) return;
    closed = true;
    cancelHover();
    for (const cancel of deferredCancels) cancel();
    for (const close of ownerCloses) close();
    queue.length = 0;
    requests.clear();
  };

  const control: ConversationHydrationControl = {
    enqueue(threadId, run, priority = "background") {
      if (closed) return () => {};
      let request = requests.get(threadId);
      if (request) {
        request.consumers++;
        if (!request.active && priority === "interactive") request.priority = priority;
      } else {
        request = { threadId, run, priority, sequence: nextSequence++, consumers: 1, active: false };
        requests.set(threadId, request);
        queue.push(request);
        pump();
      }
      const consumer = request;
      let cancelled = false;
      return () => {
        if (cancelled || closed) return;
        cancelled = true;
        consumer.consumers = Math.max(0, consumer.consumers - 1);
        if (!consumer.active && consumer.consumers === 0) {
          requests.delete(threadId);
          pump();
        }
      };
    },
    isPending: (threadId) => (requests.get(threadId)?.consumers ?? 0) > 0,
    scheduleHover(work) {
      cancelHover();
      if (closed) return;
      hoverCancel = start(wait(50).pipe(Effect.andThen(Effect.sync(() => {
        hoverCancel = undefined;
        if (!closed) hoverRequestCancel = work();
      }))));
    },
    cancelHover,
    openHydratorOwner() {
      const child = Scope.forkUnsafe(scope);
      const cancels = new Set<() => void>();
      let released = closed;
      const close = () => {
        if (released) return;
        released = true;
        for (const cancel of cancels) cancel();
        cancels.clear();
        ownerCloses.delete(close);
      };
      if (!closed) ownerCloses.add(close);
      runner.start(Scope.addFinalizer(child, Effect.sync(close)));
      const run = (program: Effect.Effect<void>) => new Promise<void>((resolve) => {
        if (released) { resolve(); return; }
        start(program.pipe(Effect.ensuring(Effect.sync(resolve))), child);
      });
      return {
        get closed() { return released; },
        run(request, apply, failed = () => {}) {
          return run(Effect.tryPromise({ try: request, catch: (cause) => new HydrationRequestFailed({ cause }) }).pipe(
            Effect.andThen((value) => Effect.sync(() => { if (!released) apply(value); })),
            Effect.catchTag("HydrationRequestFailed", (error) => Effect.sync(() => { if (!released) failed(error.cause); })),
          ));
        },
        wait(waiters, milliseconds) {
          return run(Effect.callback<void>((resume) => {
            const finish = () => resume(Effect.void);
            waiters.add(finish);
            return Effect.sync(() => { waiters.delete(finish); });
          }).pipe(Effect.raceFirst(wait(milliseconds))));
        },
        delay(milliseconds, work) {
          if (released) return () => {};
          return start(wait(milliseconds).pipe(Effect.andThen(Effect.sync(() => { if (!released) work(); }))), child);
        },
        retireAfterPaint(work) {
          if (released) return;
          const ready = typeof globalThis.requestAnimationFrame === "function" ? nextFrame : wait(0);
          start(ready.pipe(Effect.andThen(Effect.sync(() => { if (!released) work(); }))), child);
        },
        defer(work, options) {
          if (released) return { cancel() {}, cancelled: true };
          let cancel = () => {};
          const handle = control.defer(() => { cancels.delete(cancel); if (!released) work(); }, options);
          cancel = handle.cancel;
          if (!handle.cancelled) cancels.add(cancel);
          return handle;
        },
        close() {
          close();
          runner.start(Scope.close(child, Exit.void));
        },
      };
    },
    defer(work, options = {}) {
      let cancelled = closed;
      let interrupt = () => {};
      const cancel = () => {
        cancelled = true;
        deferredCancels.delete(cancel);
        interrupt();
      };
      if (!closed) {
        deferredCancels.add(cancel);
        const delay = Math.max(0, options.delayMs ?? 0);
        const deadline = Math.max(delay, options.maxDelayMs ?? 100);
        const ready = delay === 0 && typeof globalThis.requestAnimationFrame === "function" ? nextFrame : wait(delay);
        interrupt = start(ready.pipe(
          Effect.raceFirst(wait(deadline)),
          Effect.andThen(Effect.sync(() => {
            if (cancelled || closed) return;
            cancelled = true;
            deferredCancels.delete(cancel);
            work();
          })),
        ));
      }
      return { cancel, get cancelled() { return cancelled; } };
    },
    openPrefetchOwner() {
      if (closed) return { enqueue() {}, close() {} };
      const child = Scope.forkUnsafe(scope);
      const cancels = new Set<() => void>();
      let released: boolean = false;
      const close = () => {
        released = true;
        for (const cancel of cancels) cancel();
        cancels.clear();
        ownerCloses.delete(close);
      };
      if (!closed) ownerCloses.add(close);
      runner.start(Scope.addFinalizer(child, Effect.sync(close)));
      return {
        enqueue(threadId, run) { if (!released) cancels.add(control.enqueue(threadId, run)); },
        close() {
          if (released) return;
          close();
          runner.start(Scope.close(child, Exit.void));
        },
      };
    },
    resetQueued,
    closeAdmission,
    dispose: Effect.sync(closeAdmission).pipe(Effect.andThen(Scope.close(scope, Exit.void))),
  };
  return control;
}
