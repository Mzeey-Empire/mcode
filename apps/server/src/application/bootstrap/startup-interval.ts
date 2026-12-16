/** Owns one startup interval, including a start racing with shutdown. */
export function createStartupInterval() {
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  return {
    start(callback: () => void, intervalMs: number): void {
      if (stopped || timer !== undefined) return;
      timer = setInterval(callback, intervalMs);
      timer.unref();
    },
    stop(): void {
      stopped = true;
      clearInterval(timer);
      timer = undefined;
    },
  };
}
