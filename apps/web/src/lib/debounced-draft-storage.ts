import type { PersistStorage, StorageValue } from "zustand/middleware";
import { composerDraftStorage } from "@/lib/composer-draft-storage";

/** Quiet time after the last draft change before the durable write happens. */
export const DRAFT_WRITE_DELAY_MS = 300;

/** Longest time continuous edits can wait before a durable write. */
export const DRAFT_WRITE_MAX_WAIT_MS = 1000;

const writers = new Set<() => void>();

/**
 * Writes every draft store's pending change now. Call it when the user leaves the draft (owner handoff,
 * blur, unmount) and when the window goes away, so the delay never costs text.
 */
export function flushPendingDraftWrites(): void {
  for (const flush of writers) flush();
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushPendingDraftWrites);
}

/**
 * Zustand persist storage that keeps only the newest state and writes it once, `DRAFT_WRITE_DELAY_MS` after
 * the last change, or after `DRAFT_WRITE_MAX_WAIT_MS` of continuous edits. Persist hands over the state
 * on every `set`, so the caller's `partialize` must stay cheap (return the live references); `project`
 * builds the serializable shape and runs at flush time, once.
 *
 * Because only the newest state survives, a clear, delete or rollback that follows a pending write
 * replaces it, and a stale timer can never bring text back.
 */
export function createDebouncedDraftStorage<S>(project: (state: S) => unknown): PersistStorage<S> {
  let pending: { name: string; value: StorageValue<S> } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let maxWaitTimer: ReturnType<typeof setTimeout> | null = null;

  const cancel = (): void => {
    if (timer !== null) clearTimeout(timer);
    if (maxWaitTimer !== null) clearTimeout(maxWaitTimer);
    timer = null;
    maxWaitTimer = null;
    pending = null;
  };

  const flush = (): void => {
    const write = pending;
    cancel();
    if (!write) return;
    composerDraftStorage.setItem(
      write.name,
      JSON.stringify({ state: project(write.value.state), version: write.value.version }),
    );
  };
  writers.add(flush);

  return {
    getItem: (name) => {
      const raw = composerDraftStorage.getItem(name);
      // The stored shape is what `project` produced; the store's `merge` validates it as untrusted input.
      return raw === null ? null : (JSON.parse(raw) as StorageValue<S>);
    },
    setItem: (name, value) => {
      if (timer !== null) clearTimeout(timer);
      pending = { name, value };
      timer = setTimeout(flush, DRAFT_WRITE_DELAY_MS);
      if (maxWaitTimer === null) maxWaitTimer = setTimeout(flush, DRAFT_WRITE_MAX_WAIT_MS);
    },
    removeItem: (name) => {
      cancel();
      composerDraftStorage.removeItem(name);
    },
  };
}
