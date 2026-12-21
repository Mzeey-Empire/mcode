import { useCallback, useEffect, useInsertionEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { useWorkerPool, WorkerPoolContext } from "@pierre/diffs/react";
import { getPierreWorkerPool, releasePierreWorkerPool } from "@/transport/pierreWorkerPool";

let instanceCount = 0;

function ScopedWorkerPool({ children }: { readonly children: ReactNode }) {
  const [pool] = useState(getPierreWorkerPool);
  // Match Pierre's insertion/passive cleanup split so overlapping views retain the singleton.
  useInsertionEffect(() => {
    if (!pool) return;
    instanceCount += 1;
    return () => { instanceCount -= 1; };
  }, [pool]);
  useEffect(() => () => {
    if (instanceCount === 0) releasePierreWorkerPool();
  }, []);
  return <WorkerPoolContext.Provider value={pool}>{children}</WorkerPoolContext.Provider>;
}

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
    <ScopedWorkerPool>
      {children}
    </ScopedWorkerPool>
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
