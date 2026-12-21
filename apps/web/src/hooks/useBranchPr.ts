import { startInterval } from "@mcode/shared/effect";
import { useEffect, useRef, useState } from "react";
import { getTransport, type PrInfo } from "@/transport";

const POLL_INTERVAL_MS = 30_000;

/**
 * Polls for a PR associated with the given branch.
 * Re-polls every 30 seconds. Pauses when the document is hidden.
 * Returns the current PrInfo or null.
 *
 * Tracks both the branch and cwd alongside the PR data so that when either
 * changes (e.g. the user switches threads or workspaces), null is returned
 * synchronously on the first re-render before the reset effect has had a
 * chance to run. This prevents a stale PR from a previous thread from being
 * applied to the newly active thread.
 */
export function useBranchPr(
  branch: string | null,
  cwd: string | null,
): PrInfo | null {
  const [state, setState] = useState<{
    branch: string | null;
    cwd: string | null;
    pr: PrInfo | null;
  }>({ branch: null, cwd: null, pr: null });
  const cancelIntervalRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!branch || !cwd) {
      return;
    }

    let cancelled = false;

    const fetchPr = () => {
      getTransport()
        .getBranchPr(branch, cwd)
        .then((result) => {
          if (!cancelled) setState({ branch, cwd, pr: result });
        })
        .catch(() => {
          // Keep last known value on error
        });
    };

    fetchPr();
    cancelIntervalRef.current = startInterval(POLL_INTERVAL_MS, fetchPr);

    const onVisibilityChange = () => {
      if (document.hidden) {
        if (cancelIntervalRef.current) {
          cancelIntervalRef.current();
          cancelIntervalRef.current = null;
        }
      } else {
        cancelIntervalRef.current?.();
        fetchPr();
        cancelIntervalRef.current = startInterval(POLL_INTERVAL_MS, fetchPr);
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      cancelled = true;
      cancelIntervalRef.current?.();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [branch, cwd]);

  return state.branch === branch && state.cwd === cwd ? state.pr : null;
}
