import { Data, Effect } from "effect";
import { startBoundary, type BoundaryRunner } from "@mcode/shared/effect";

/** Error raised when queued browser work is cancelled before or during execution. */
export class BrowserAutomationCancelledError extends Data.TaggedError("BrowserAutomationCancelledError")<{ readonly message: string }> {
  constructor(message = "Browser automation operation was cancelled") {
    super({ message });
    this.name = "BrowserAutomationCancelledError";
  }
}

/** Error raised when a bounded browser target queue is full. */
export class BrowserAutomationQueueFullError extends Data.TaggedError("BrowserAutomationQueueFullError")<{ readonly message: string }> {
  constructor() {
    super({ message: "Browser automation target queue is full" });
    this.name = "BrowserAutomationQueueFullError";
  }
}

interface QueueItem<T> {
  run: (signal: AbortSignal) => Promise<T>;
  controller: AbortController;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
  stop: () => void;
  mapCancellation: (reason: unknown) => unknown;
}

/** Serializes work per browser target while bounding concurrency across all tabs. */
export class BrowserAutomationScheduler {
  private readonly queues = new Map<string, QueueItem<unknown>[]>();
  private readonly runningTargets = new Set<string>();
  private readonly activeItems = new Map<string, QueueItem<unknown>>();
  private activeCount = 0;
  private stopped = false;

  constructor(
    private readonly globalConcurrency = 5,
    private readonly perTargetQueueLimit = 32,
    private readonly runner: Pick<BoundaryRunner<never>, "start"> = { start: startBoundary },
  ) {}

  /** Queues work behind earlier actions for the same target. */
  enqueue<T>(
    targetKey: string,
    run: (signal: AbortSignal) => Promise<T>,
    mapCancellation: (reason: unknown) => unknown = (reason) => reason,
  ): { promise: Promise<T>; cancel: () => void } {
    if (this.stopped) {
      return { promise: Promise.reject(new BrowserAutomationCancelledError()), cancel: () => undefined };
    }
    const queue = this.queues.get(targetKey) ?? [];
    if (queue.length >= this.perTargetQueueLimit) {
      return {
        promise: Promise.reject(new BrowserAutomationQueueFullError()),
        cancel: () => undefined,
      };
    }
    const controller = new AbortController();
    let item!: QueueItem<T>;
    const promise = new Promise<T>((resolve, reject) => {
      item = { run, controller, resolve, reject, stop: () => undefined, mapCancellation };
    });
    queue.push(item as QueueItem<unknown>);
    this.queues.set(targetKey, queue);
    this.pump();
    return {
      promise,
      cancel: () => {
        if (controller.signal.aborted) return;
        const cancellation = new BrowserAutomationCancelledError();
        controller.abort(cancellation);
        item.stop();
        const current = this.queues.get(targetKey);
        if (!current || !current.includes(item as QueueItem<unknown>)) return;
        current.splice(current.indexOf(item as QueueItem<unknown>), 1);
        item.reject(cancellation);
        if (current.length === 0) this.queues.delete(targetKey);
      },
    };
  }

  /** Cancels queued and active work for one exact target. */
  cancelTarget(targetKey: string, reason: Error = new BrowserAutomationCancelledError("Browser target changed or closed")): void {
    const active = this.activeItems.get(targetKey);
    const queue = this.queues.get(targetKey);
    if (queue) {
      for (const item of queue) {
        item.controller.abort(reason);
        item.reject(reason);
      }
      queue.length = 0;
      if (!this.runningTargets.has(targetKey)) this.queues.delete(targetKey);
    }
    if (active) {
      active.controller.abort(reason);
      active.stop();
    }
  }

  /** Returns bounded scheduler counters for status and stress assertions. */
  getCounters(): { active: number; queued: number; targets: number } {
    let queued = 0;
    for (const queue of this.queues.values()) queued += queue.length;
    return { active: this.activeCount, queued, targets: this.queues.size };
  }

  /** Cancels every target when the owning runtime is disposed. */
  dispose(): void {
    this.stopped = true;
    for (const key of this.queues.keys()) this.cancelTarget(key);
  }

  private pump(): void {
    if (this.stopped) return;
    if (this.activeCount >= this.globalConcurrency) return;
    for (const [targetKey, queue] of this.queues) {
      if (this.activeCount >= this.globalConcurrency) break;
      if (this.runningTargets.has(targetKey)) continue;
      const item = queue.shift();
      if (!item) {
        this.queues.delete(targetKey);
        continue;
      }
      if (item.controller.signal.aborted) {
        item.reject(new BrowserAutomationCancelledError());
        continue;
      }
      this.runningTargets.add(targetKey);
      this.activeItems.set(targetKey, item);
      this.activeCount += 1;
      item.stop = this.runner.start(Effect.callback<unknown, unknown>((resume) => {
        item.run(item.controller.signal).then(
          (value) => resume(Effect.succeed(value)),
          (error: unknown) => resume(Effect.fail(error)),
        );
        return Effect.sync(() => {
          // Only runtime disposal interrupts a job without aborting it first; queued jobs must be rejected then, or they would start on a disposed runtime.
          if (!item.controller.signal.aborted) {
            item.controller.abort(new BrowserAutomationCancelledError());
            this.dispose();
          }
        });
      }).pipe(
        Effect.match({ onSuccess: item.resolve, onFailure: item.reject }),
        Effect.onInterrupt(() => Effect.sync(() => {
          item.reject(item.mapCancellation(item.controller.signal.reason ?? new BrowserAutomationCancelledError()));
        })),
        Effect.ensuring(Effect.sync(() => {
          this.runningTargets.delete(targetKey);
          this.activeItems.delete(targetKey);
          this.activeCount -= 1;
          if ((this.queues.get(targetKey)?.length ?? 0) === 0) this.queues.delete(targetKey);
          this.pump();
        })),
      ));
    }
  }
}
