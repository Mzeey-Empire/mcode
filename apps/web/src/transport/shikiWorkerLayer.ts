import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Context, Data, Effect, Exit, Layer, Scope } from "effect";

/** Generic response shape coming back from the worker. */
export interface WorkerResponse {
  id: string;
  [key: string]: unknown;
}

/** A request sent to the shared Shiki worker. */
export interface ShikiWorkerRequest {
  id: string;
  type: "highlight" | "tokenize";
  [key: string]: unknown;
}

class ShikiWorkerUnavailable extends Data.TaggedError("ShikiWorkerUnavailable")<{ readonly cause: unknown }> {}

/** Owns the warm worker, request subscriptions and coordinator cleanup. */
export interface ShikiWorkersControl {
  readonly request: (message: ShikiWorkerRequest, receive: (response: WorkerResponse | null) => void) => () => void;
  readonly own: (cleanup: () => void) => (() => void) | null;
  readonly resetForPerformance: () => void;
  readonly closeAdmission: () => void;
  readonly dispose: Effect.Effect<void>;
}

/** Shiki resources within the renderer's existing runtime. */
export class ShikiWorkers extends Context.Service<ShikiWorkers, ShikiWorkersControl>()("mcode/web/ShikiWorkers") {}

let activeWorkers: ShikiWorkersControl | null = null;
let generation = 0;

/** Invalidates results and cache entries when a worker generation ends. */
export function getShikiWorkerGeneration(): number {
  return generation;
}

/** Supports standalone hooks without creating another ManagedRuntime. */
export function shikiWorkers(): ShikiWorkersControl {
  if (!activeWorkers) activeWorkers = makeControl(Scope.makeUnsafe(), { run: runBoundary, start: startBoundary });
  return activeWorkers;
}

/** Composes lazy worker acquisition into renderer shutdown without importing UI code. */
export function makeShikiWorkerLayer(runner: BoundaryRunner<never>) {
  return Layer.effect(ShikiWorkers, Effect.gen(function* () {
    if (activeWorkers) yield* activeWorkers.dispose;
    const scope = yield* Scope.fork(yield* Effect.scope);
    const control = makeControl(scope, runner);
    activeWorkers = control;
    yield* Effect.addFinalizer(() => Effect.sync(control.closeAdmission));
    return control;
  }));
}

function makeControl(scope: Scope.Closeable, runner: BoundaryRunner<never>): ShikiWorkersControl {
  let closed = false;
  let worker: Worker | null = null;
  let workerScope: Scope.Closeable | null = null;
  const owners = new Set<() => void>();
  const pending = new Map<string, { finish: (response: WorkerResponse | null) => void; cancel: () => void }>();
  const own = (cleanup: () => void): (() => void) | null => {
    if (closed) return null;
    const owner = Scope.forkUnsafe(scope);
    const release = () => { runner.start(Scope.close(owner, Exit.void)); };
    owners.add(release);
    runner.start(Effect.acquireRelease(Effect.void, () => Effect.sync(() => {
      owners.delete(release);
      cleanup();
    })).pipe(Effect.provideService(Scope.Scope, owner)));
    return release;
  };
  const releaseWorker = () => {
    worker = null;
    const previous = workerScope;
    workerScope = null;
    if (previous) runner.start(Scope.close(previous, Exit.void));
  };
  const acquireWorker = Effect.suspend(() => {
    if (worker) return Effect.succeed(worker);
    const owner = Scope.forkUnsafe(scope);
    workerScope = owner;
    return Effect.acquireRelease(Effect.try({
      try: () => {
        const acquired = new Worker(new URL("../workers/shiki.worker.ts", import.meta.url), { type: "module" });
        worker = acquired;
        acquired.onmessage = (event: MessageEvent<WorkerResponse>) => {
          if (!closed && worker === acquired) pending.get(event.data.id)?.finish(event.data);
        };
        acquired.onerror = () => {
          if (closed || worker !== acquired) return;
          generation++;
          releaseWorker();
          // Settling a coordinator job can admit replacement work on a fresh worker.
          const crashedRequests = Array.from(pending.values());
          for (const request of crashedRequests) request.finish(null);
        };
        return acquired;
      },
      catch: (cause) => {
        releaseWorker();
        return new ShikiWorkerUnavailable({ cause });
      },
    }), (acquired) => Effect.sync(() => {
      acquired.onmessage = null;
      acquired.onerror = null;
      acquired.terminate();
    })).pipe(Effect.provideService(Scope.Scope, owner));
  });
  const closeAdmission = () => {
    if (closed) return;
    closed = true;
    generation++;
    for (const release of owners) release();
    releaseWorker();
  };
  return {
    own,
    request(message, receive) {
      if (closed) return () => {};
      let active = true;
      let release = () => {};
      const finish = (response: WorkerResponse | null) => {
        if (!active) return;
        active = false;
        pending.delete(message.id);
        release();
        receive(response);
      };
      const cancel = () => {
        active = false;
        pending.delete(message.id);
        release();
      };
      release = own(() => finish(null)) ?? release;
      runner.start(Effect.gen(function* () {
        const acquired = yield* acquireWorker;
        pending.set(message.id, { finish, cancel });
        yield* Effect.try({
          try: () => acquired.postMessage(message),
          catch: (cause) => new ShikiWorkerUnavailable({ cause }),
        });
      }).pipe(Effect.catchTag("ShikiWorkerUnavailable", () => Effect.sync(() => finish(null)))));
      return cancel;
    },
    resetForPerformance() {
      if (closed) return;
      generation++;
      // Cold-cycle reset deliberately drops callbacks instead of delivering null.
      for (const request of pending.values()) request.cancel();
      releaseWorker();
    },
    closeAdmission,
    dispose: Effect.sync(closeAdmission).pipe(Effect.andThen(Scope.close(scope, Exit.void))),
  };
}
