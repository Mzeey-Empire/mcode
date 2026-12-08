import { useCallback, useEffect, useRef, useState } from "react";
import type { StartupFix } from "@mcode/contracts/startup-fix";
import { useConnectionStore } from "@/stores/connectionStore";
import { useToastStore } from "@/stores/toastStore";
import { getTransport } from "@/transport";
import { endedSetupFix, fixForThread, runningSetupFix, useStartupFixStore, type EndedStartupFix } from "./state/startup-fix-store";

/** Loads a thread's fix relationships on mount and after a reconnect, since a push missed offline is not replayed. */
export function useLoadStartupFixes(threadId: string | undefined): void {
  const connected = useConnectionStore((state) => state.status === "connected");
  useEffect(() => {
    if (!threadId || !connected) return;
    void useStartupFixStore.getState().load(threadId).catch(() => undefined);
  }, [threadId, connected]);
}

/** The running Setup fix of a parent thread, if any. */
export function useRunningSetupFix(parentThreadId: string | undefined): StartupFix | undefined {
  return useStartupFixStore((state) => runningSetupFix(state.fixesById, parentThreadId));
}

/** The newest Setup fix of a parent thread once it has an outcome. */
export function useEndedSetupFix(parentThreadId: string | undefined): EndedStartupFix | undefined {
  return useStartupFixStore((state) => endedSetupFix(state.fixesById, parentThreadId));
}

/** The fix that created this thread, when it is a fix thread. */
export function useFixForThread(threadId: string): StartupFix | undefined {
  return useStartupFixStore((state) => fixForThread(state.fixesById, threadId));
}

function showFailure(title: string, error: unknown): void {
  useToastStore.getState().show({ kind: "failed", title, meta: error instanceof Error ? error.message : undefined });
}

/** A fix action on its way to the server; its button shows loading until it settles. */
export interface StartupFixAction {
  readonly pending: boolean;
  readonly run: () => void;
}

/**
 * Fix with agent for a thread stopped on a failed Setup. The request id outlives a failure, so
 * a retry of the same click replays the server's fix instead of starting a second one.
 */
export function useStartFix(threadId: string): StartupFixAction {
  const [pending, setPending] = useState(false);
  const requestId = useRef<string | null>(null);
  const run = useCallback(() => {
    requestId.current ??= crypto.randomUUID();
    setPending(true);
    getTransport().startStartupFix({ threadId, clientRequestId: requestId.current, target: { kind: "setup" } })
      .then((fix) => {
        requestId.current = null;
        useStartupFixStore.getState().apply(fix);
      })
      .catch((error: unknown) => showFailure("Could not start the fix", error))
      .finally(() => setPending(false));
  }, [threadId]);
  return { pending, run };
}

/** Stop fix for the parent thread's running fix. */
export function useStopFix(threadId: string): StartupFixAction {
  const [pending, setPending] = useState(false);
  const run = useCallback(() => {
    setPending(true);
    getTransport().stopStartupFix(threadId)
      .then((fix) => {
        if (fix) useStartupFixStore.getState().apply(fix);
      })
      .catch((error: unknown) => showFailure("Could not stop the fix", error))
      .finally(() => setPending(false));
  }, [threadId]);
  return { pending, run };
}
