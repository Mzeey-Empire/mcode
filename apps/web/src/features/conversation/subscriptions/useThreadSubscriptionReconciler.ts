import { useEffect, useRef } from "react";
import { getTransport } from "@/transport";
import { openThreadSubscriptionReconciler, type ThreadSubscriptionInput, type ThreadSubscriptionOwner } from "./threadSubscriptionReconciler";

/** Inputs for the conversation subscription transport reconciler. */
export type UseThreadSubscriptionReconcilerInput = ThreadSubscriptionInput;

/** Forwards committed inputs to a fresh scope for each mounted owner. */
export function useThreadSubscriptionReconciler({
  activeThreadId, desiredThreadIds, connectionStatus, runningThreadIds, canonicalRecoverySignature,
}: UseThreadSubscriptionReconcilerInput): void {
  const owner = useRef<ThreadSubscriptionOwner | null>(null);
  useEffect(() => {
    const mountedOwner = openThreadSubscriptionReconciler(getTransport);
    owner.current = mountedOwner;
    return () => {
      if (owner.current === mountedOwner) owner.current = null;
      mountedOwner.close();
    };
  }, []);
  useEffect(() => { owner.current?.update({
    activeThreadId, desiredThreadIds, connectionStatus, runningThreadIds, canonicalRecoverySignature,
  }); }, [
    activeThreadId,
    desiredThreadIds,
    connectionStatus,
    runningThreadIds,
    canonicalRecoverySignature,
  ]);
}
