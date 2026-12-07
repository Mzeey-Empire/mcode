import type { ReactNode } from "react";
import { WorkerPoolContextProvider } from "@pierre/diffs/react";

const PIERRE_WORKER_POOL_SIZE = 3;

const pierrePoolOptions = {
  poolSize: PIERRE_WORKER_POOL_SIZE,
  workerFactory: () =>
    new Worker(new URL("@pierre/diffs/worker/worker.js", import.meta.url), {
      type: "module",
    }),
};

/**
 * Highlights every pierre diff below it on a shared pool of workers, so Review and
 * the pull request Code tab pay for one set of highlighter threads. jsdom and other
 * non-DOM environments have no Worker; pierre then highlights on the main thread.
 */
export function PierreWorkerPool({ children }: { readonly children: ReactNode }) {
  if (typeof Worker === "undefined") return <>{children}</>;
  return (
    <WorkerPoolContextProvider poolOptions={pierrePoolOptions} highlighterOptions={{}}>
      {children}
    </WorkerPoolContextProvider>
  );
}
