import { useCallback, useEffect, useRef, useState } from "react";

/** How long an armed merge button waits for its second click before it reverts. */
export const MERGE_ARM_MS = 4000;

/** A second click this soon after arming is a double-click, not a confirmation. */
export const MERGE_DOUBLE_CLICK_MS = 400;

/** What an armed button will do on its second click. */
export interface ArmedMerge {
  /** Armed from the menu's Merge now, so the button reads "Confirm merge now". */
  readonly now: boolean;
}

interface ArmedState extends ArmedMerge {
  /** What the button acted on when it armed. A different key means a click would now do something else. */
  readonly key: string;
}

/** The armed state of the merge bar's button and the two ways out of it. */
export interface MergeArming {
  readonly armed: ArmedMerge | null;
  /** Arm the button: the next click, after the double-click guard, merges. */
  arm: (now?: boolean) => void;
  /** Revert to the first state. */
  disarm: () => void;
  /**
   * Take the click on an armed button. Returns true when it confirms the merge, which also reverts the button;
   * a click inside the double-click guard returns false and leaves the button armed.
   */
  confirm: () => boolean;
}

/**
 * Two-click confirmation for a merge. Merging cannot be undone, so the first click arms the button and the
 * second merges. The button reverts by itself after {@link MERGE_ARM_MS}, and disarms as soon as `resetKey`
 * differs from the one it armed under (a different method or scope), even if the key later returns, so a click
 * never confirms something other than what the label named.
 */
export function useMergeArming(resetKey: string): MergeArming {
  const [state, setState] = useState<ArmedState | null>(null);
  // A change event disarms for good: matching the key alone would read as armed again if the method came back.
  if (state !== null && state.key !== resetKey) setState(null);
  const armed = state?.key === resetKey ? state : null;
  const armedAt = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }, []);

  const disarm = useCallback(() => {
    clearTimer();
    setState(null);
  }, [clearTimer]);

  const arm = useCallback(
    (now = false) => {
      clearTimer();
      armedAt.current = Date.now();
      setState({ now, key: resetKey });
      timer.current = setTimeout(disarm, MERGE_ARM_MS);
    },
    [clearTimer, disarm, resetKey],
  );

  const confirm = useCallback(() => {
    if (Date.now() - armedAt.current < MERGE_DOUBLE_CLICK_MS) return false;
    disarm();
    return true;
  }, [disarm]);

  useEffect(() => clearTimer, [clearTimer]);

  return { armed, arm, disarm, confirm };
}
