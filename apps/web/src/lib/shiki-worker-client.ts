import { shikiWorkers } from "@/transport/shikiWorkerLayer";

export { getShikiWorkerGeneration as getWorkerGeneration, type WorkerResponse } from "@/transport/shikiWorkerLayer";

/** Posts a highlight request with a fresh cancellable subscription. */
export const requestShiki: ReturnType<typeof shikiWorkers>["request"] = (message, receive) =>
  shikiWorkers().request(message, receive);

/** Retains coordinator cleanup in a fresh child scope of the renderer. */
export function ownHighlightCoordinator(cleanup: () => void): (() => void) | null {
  return shikiWorkers().own(cleanup);
}

/** Resets the shared worker for a performance cold-cycle boundary. */
export function resetWorkerForPerformance(): void {
  if (!import.meta.env.VITE_MCODE_PERFORMANCE_MODE) return;
  shikiWorkers().resetForPerformance();
}

let nextId = 0;

/** Returns a unique request ID. */
export function nextRequestId(prefix: string): string {
  return `${prefix}-${nextId++}`;
}
