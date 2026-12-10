import { Effect } from "effect";

/** Owns one startup interval, including a start racing with shutdown. */
export function createStartupInterval() {
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  function stop(): void {
    stopped = true;
    clearInterval(timer);
    timer = undefined;
  }
  return {
    start(callback: () => void, intervalMs: number) {
      return Effect.acquireRelease(Effect.sync(() => {
        if (stopped || timer !== undefined) return;
        timer = setInterval(callback, intervalMs);
        timer.unref();
      }), () => Effect.sync(stop));
    },
    stop,
  };
}
