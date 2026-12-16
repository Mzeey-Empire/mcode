/**
 * Coordinates client-side memory reclamation during background idle.
 * After 60 seconds of window blur: evicts the tool call record cache and
 * notifies the server to enter background idle mode.
 * On focus: notifies the server to restore normal operation.
 */

import { useEffect } from "react";
import { startTimeout } from "@mcode/shared/effect";
import { getTransport } from "@/transport";
import { useThreadStore } from "@/stores/threadStore";

/** Delay before entering background idle after window blur (ms). */
const BACKGROUND_IDLE_DELAY_MS = 60_000;

/**
 * Hook that manages frontend idle reclamation.
 * Mount once in the root App component.
 */
export function useIdleReclamation(): void {
  useEffect(() => {
    let cancelTimer: (() => void) | null = null;
    let didEnterBackground = false;

    const onBlur = () => {
      // Guard against double-blur: cancel any pending timer before creating a new one
      if (cancelTimer) {
        cancelTimer();
        cancelTimer = null;
      }
      cancelTimer = startTimeout(BACKGROUND_IDLE_DELAY_MS, () => {
        didEnterBackground = true;
        cancelTimer = null;

        // Notify server to enter background idle
        try {
          getTransport().setBackground(true).catch(() => {});
        } catch {
          // Transport not initialized yet - skip
        }

        // Evict client-side caches
        useThreadStore.getState().clearToolCallRecordCache();
        useThreadStore.getState().applyConversationMemoryPressure("warning");
      });
    };

    const onFocus = () => {
      if (cancelTimer) {
        cancelTimer();
        cancelTimer = null;
      }
      // Only notify server if we actually entered background idle
      if (didEnterBackground) {
        didEnterBackground = false;
        try {
          getTransport().setBackground(false).catch(() => {});
        } catch {
          // Transport not initialized yet - skip
        }
      }
    };

    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);

    return () => {
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      cancelTimer?.();
    };
  }, []);
}
