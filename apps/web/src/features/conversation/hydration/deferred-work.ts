import { conversationHydration } from "@/transport/conversationHydrationLayer";

/** Options controlling a bounded deferred task. */
export interface DeferredWorkOptions {
  /** Delay before running the task. Defaults to the next available frame. */
  delayMs?: number;
  /** Maximum delay before the task runs even when frames are unavailable. */
  maxDelayMs?: number;
}

/** Handle returned by {@link scheduleDeferredWork}. */
export interface DeferredWorkHandle {
  /** Cancel the task when the owning selection is superseded. */
  cancel(): void;
  /** Whether cancellation has already been requested. */
  readonly cancelled: boolean;
}

/** Schedule non-critical hydration work with a bounded, cancellable delay. */
export function scheduleDeferredWork(
  work: () => void,
  options: DeferredWorkOptions = {},
): DeferredWorkHandle {
  return conversationHydration().defer(work, options);
}
