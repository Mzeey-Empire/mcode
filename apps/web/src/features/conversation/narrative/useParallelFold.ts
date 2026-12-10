import { useCallback, useEffect, useRef, type RefObject } from "react";
import type { ParallelPhase } from "./parallel-calls";

/** How long a settled parallel group stays open before it folds. */
export const PARALLEL_FOLD_DELAY_MS = 1200;

/** The component that owns open state, as the fold sees it. */
export interface ParallelFoldOwner {
  isOpen(key: string): boolean;
  setOpen(key: string, open: boolean): void;
}

interface FoldState {
  /** Groups seen running in this lifetime; a reloaded group was never seen, so it never opens itself. */
  readonly seen: Set<string>;
  /** Groups the user opened or closed; the fold leaves them alone. */
  readonly touched: Set<string>;
  readonly timers: Map<string, number>;
}

function cancelFold({ timers }: FoldState, key: string): void {
  window.clearTimeout(timers.get(key));
  timers.delete(key);
}

function observeRunning(state: FoldState, owner: ParallelFoldOwner, key: string): void {
  cancelFold(state, key);
  if (state.seen.has(key)) return;
  state.seen.add(key);
  if (!state.touched.has(key) && !owner.isOpen(key)) owner.setOpen(key, true);
}

function observeSettled(state: FoldState, ownerRef: RefObject<ParallelFoldOwner>, key: string): void {
  if (!state.seen.has(key) || state.touched.has(key) || state.timers.has(key)) return;
  state.timers.set(key, window.setTimeout(() => {
    state.timers.delete(key);
    const owner = ownerRef.current;
    if (!state.touched.has(key) && owner.isOpen(key)) owner.setOpen(key, false);
  }, PARALLEL_FOLD_DELAY_MS));
}

/**
 * Opens a parallel group while it runs and folds it a beat after it settles, unless the user opened
 * or closed it first. The owner of the open state calls it, so the timer lives and dies with that state.
 * Returns the function the owner calls when the user toggles a group.
 */
export function useParallelFold(phases: ReadonlyMap<string, ParallelPhase>, owner: ParallelFoldOwner): (key: string) => void {
  const ownerRef = useRef(owner);
  const stateRef = useRef<FoldState>({ seen: new Set(), touched: new Set(), timers: new Map() });

  useEffect(() => {
    ownerRef.current = owner;
  });

  // Runs after every render; `seen` and `timers` make each group open once and schedule its fold once, so a repeat changes nothing.
  useEffect(() => {
    const state = stateRef.current;
    for (const [key, phase] of phases) {
      if (phase === "running") observeRunning(state, ownerRef.current, key);
      else observeSettled(state, ownerRef, key);
    }
    for (const key of state.timers.keys()) if (!phases.has(key)) cancelFold(state, key);
  });

  useEffect(() => {
    const { timers } = stateRef.current;
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
    };
  }, []);

  return useCallback((key: string) => {
    const state = stateRef.current;
    state.touched.add(key);
    cancelFold(state, key);
  }, []);
}
