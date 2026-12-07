import { useEffect } from "react";
import { usePullRequestStore } from "@/features/pull-requests/state/pullRequestStore";
import type { PullRequestTransport } from "@/transport/pull-requests";

/**
 * Keeps a mounted pull request view from waiting on a GitHub viewer lookup that nobody is running.
 *
 * The lookup is shared, and another screen can cancel it (the Inbox does when it unmounts), which leaves the viewer
 * `loading` with no operation behind it. A view that stays mounted would then show "loading" for good and hold back
 * everything keyed to the viewer. A `loading` viewer with no operation is the not-yet-asked state, so a mounted view
 * asks again: it ends in `ready`, or in a retryable `error`.
 */
export function usePullRequestViewerLookup(transport: PullRequestTransport | undefined): void {
  const lookupIdle = usePullRequestStore(
    (state) => state.viewer.status === "loading" && state.activeCapabilitiesOperationId === null,
  );
  useEffect(() => {
    if (!lookupIdle) return;
    // Another view's effect in the same commit may have asked already, so ask only if it is still idle.
    const { viewer, activeCapabilitiesOperationId, loadCapabilities } = usePullRequestStore.getState();
    if (viewer.status !== "loading" || activeCapabilitiesOperationId !== null) return;
    void loadCapabilities(transport);
  }, [lookupIdle, transport]);
}
