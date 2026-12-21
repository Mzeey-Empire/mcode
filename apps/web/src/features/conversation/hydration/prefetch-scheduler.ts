import { hasCachedRecord } from "./record-cache";
import { getConversationResidency } from "@/features/conversation/residency/conversation-residency";
import { conversationHydration } from "@/transport/conversationHydrationLayer";

/** Ordering class used by the shared speculative prefetch queue. */
export type PrefetchPriority = "interactive" | "background";

/** Returns whether speculative prefetch work remains queued or running for a thread. */
export function isPrefetchPending(threadId: string): boolean {
  return conversationHydration().isPending(threadId);
}

/** Enqueue one shared background prefetch, deduplicating requests by thread. */
export function enqueueBackgroundPrefetch(
  threadId: string,
  run: () => Promise<void>,
  priority: PrefetchPriority = "background",
): () => void {
  return conversationHydration().enqueue(threadId, run, priority);
}

/**
 * Schedule a background prefetch of messages for a thread.
 * Debounced so rapid mouse movements across the sidebar don't
 * fire dozens of RPCs. No-ops if the thread is already cached
 * or a prefetch is in flight.
 */
export function schedulePrefetch(threadId: string): void {
  conversationHydration().scheduleHover(() => prefetchThread(threadId, "background"));
}

/** Cancel any pending hover prefetch (e.g. on mouse leave). */
export function cancelPrefetch(): void {
  conversationHydration().cancelHover();
}

/** Start a speculative prefetch immediately when a thread receives pointer-down. */
export function prefetchOnPointerDown(threadId: string): void {
  cancelPrefetch();
  prefetchThread(threadId, "interactive");
}

/**
 * Immediately prefetch a thread's messages into the cache via ThreadHydrator.
 * Skips if already cached or in flight. Failures are silent
 * since this is a speculative optimisation.
 */
function prefetchThread(
  threadId: string,
  priority: PrefetchPriority,
): () => void {
  if (hasCachedRecord(threadId)) return () => undefined;
  return enqueueBackgroundPrefetch(
    threadId,
    async () => {
      if (hasCachedRecord(threadId)) return;
      await getConversationResidency().prefetch(threadId);
    },
    priority,
  );
}

/** Clear queued prefetch tracking while allowing active requests to settle. */
export function __resetPrefetchForTests(): void {
  conversationHydration().resetQueued();
}
