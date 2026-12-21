import { startBoundary } from "@mcode/shared/effect";
import { WorkerPoolManager } from "@pierre/diffs/worker";
import { Effect, Exit, Scope } from "effect";

let pool: WorkerPoolManager | undefined;
let closePool: (() => void) | undefined;

/** Starts the shared diff pool at the same point as Pierre's provider. */
export function getPierreWorkerPool(): WorkerPoolManager | undefined {
  if (typeof window === "undefined") return undefined;
  if (pool) return pool;
  const scope = Scope.makeUnsafe();
  closePool = () => { startBoundary(Scope.close(scope, Exit.void)); };
  // The boundary starts synchronous acquisition immediately; worker initialization stays asynchronous.
  startBoundary(Effect.acquireRelease(
    Effect.sync(() => new WorkerPoolManager({
      poolSize: 3,
      workerFactory: () => new Worker(new URL("@pierre/diffs/worker/worker.js", import.meta.url), { type: "module" }),
    }, {})),
    (manager) => Effect.sync(() => manager.terminate()),
  ).pipe(
    Effect.tap((manager) => Effect.sync(() => { pool = manager; })),
    Effect.provideService(Scope.Scope, scope),
  ));
  return pool;
}

/** Terminates the singleton after its last diff surface unmounts. */
export function releasePierreWorkerPool(): void {
  const close = closePool;
  closePool = undefined;
  pool = undefined;
  close?.();
}
