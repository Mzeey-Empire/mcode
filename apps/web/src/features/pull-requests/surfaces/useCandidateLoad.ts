import type { PullRequestError } from "@mcode/contracts/pull-requests";
import { useEffect, useEffectEvent, useState } from "react";

/** What a candidate read returns, mapped from the server's result by the menu that asks. */
export type CandidateResult<T> =
  | { ok: true; items: readonly T[]; notice?: string }
  | { ok: false; error: PullRequestError };

/** Where a menu's candidates stand. A failure keeps the message the user can act on. */
export type CandidateLoadState<T> =
  | { status: "loading" }
  | { status: "ready"; items: readonly T[]; notice: string | null }
  | { status: "failed"; message: string };

/**
 * Reads a menu's candidates each time it opens, then again on `retry`. The server caches a repository's candidates
 * for five minutes, so reading on every open costs a local lookup, and a closed menu holds nothing stale.
 */
export function useCandidateLoad<T>(
  open: boolean,
  load: () => Promise<CandidateResult<T>>,
): { state: CandidateLoadState<T>; retry: () => void } {
  const [state, setState] = useState<CandidateLoadState<T>>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const read = useEffectEvent(load);

  useEffect(() => {
    if (!open) return;
    let current = true;
    read().then(
      (result) => {
        if (!current) return;
        setState(
          result.ok
            ? { status: "ready", items: result.items, notice: result.notice ?? null }
            : { status: "failed", message: result.error.message },
        );
      },
      () => {
        if (current) setState({ status: "failed", message: "GitHub could not be reached." });
      },
    );
    return () => {
      current = false;
      // Back to loading when the menu closes or a retry starts, so the next read never shows the last one's rows.
      setState({ status: "loading" });
    };
  }, [open, attempt]);

  return { state, retry: () => setAttempt((value) => value + 1) };
}
