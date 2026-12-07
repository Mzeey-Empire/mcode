import { useCallback, useSyncExternalStore, type ReactNode } from "react";
import { useWorkerPool, WorkerPoolContextProvider } from "@pierre/diffs/react";

const PIERRE_WORKER_POOL_SIZE = 3;

const pierrePoolOptions = {
  poolSize: PIERRE_WORKER_POOL_SIZE,
  workerFactory: () =>
    new Worker(new URL("@pierre/diffs/worker/worker.js", import.meta.url), {
      type: "module",
    }),
};

/**
 * Highlights every pierre diff below it on one pool of workers. The pool is a singleton, so every provider
 * mounted at once shares one set of threads, and the last one to unmount terminates them: a view that mounts its
 * own provider pays for the threads again each time it opens. Mount it around the whole surface that can show
 * diffs (the pull request detail pane does), not around one tab of it, so the workers start while the viewer
 * reads Summary and survive a switch between tabs. jsdom and other non-DOM environments have no Worker; pierre
 * then highlights on the main thread.
 */
export function PierreWorkerPool({ children }: { readonly children: ReactNode }) {
  if (typeof Worker === "undefined") return <>{children}</>;
  return (
    <WorkerPoolContextProvider poolOptions={pierrePoolOptions} highlighterOptions={{}}>
      {children}
    </WorkerPoolContextProvider>
  );
}

function noUnsubscribe(): void {}

/**
 * True while the pool below has not finished starting its workers. The library's CodeView draws nothing, not
 * even file headers, until then, so a view that would otherwise sit blank can draw its own placeholder.
 */
function useWorkerPoolStarting(): boolean {
  const pool = useWorkerPool();
  // Stable per pool: React resubscribes whenever this function changes, so one built in the render body would
  // unsubscribe and subscribe again on every render of every view that waits on the pool.
  const subscribe = useCallback((notify: () => void) => pool?.subscribeToStatChanges(notify) ?? noUnsubscribe, [pool]);
  return useSyncExternalStore(
    subscribe,
    () => pool !== undefined && !pool.isInitialized() && !pool.getStats().workersFailed,
  );
}

/** Renders `children` only while the pool below is still starting; see {@link useWorkerPoolStarting}. */
export function WhileWorkerPoolStarting({ children }: { readonly children: ReactNode }) {
  return useWorkerPoolStarting() ? <>{children}</> : null;
}
