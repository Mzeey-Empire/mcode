import { useMemo } from "react";
import { useParallelFold } from "../narrative/useParallelFold";
import type { MessageListItem } from "./message-list-virtualization";
import { parallelGroupEntries } from "./transcript-narrative-items";

/**
 * Opens a parallel step while it runs and folds it a beat after it settles, by the transcript's own
 * open state. Returns the function the transcript calls when the user toggles a group.
 */
export function useTranscriptParallelFold(
  items: readonly MessageListItem[],
  expanded: ReadonlySet<string>,
  toggle: (key: string) => void,
): (key: string) => void {
  const entries = useMemo(() => parallelGroupEntries(items), [items]);
  const phases = useMemo(() => new Map([...entries].map(([key, entry]) => [key, entry.phase] as const)), [entries]);
  return useParallelFold(phases, {
    isOpen: (key) => expanded.has(key),
    setOpen: (key, open) => {
      if (expanded.has(key) === open) return;
      // A call output the user opened holds its step open, and closing the step would hide it.
      if (!open && entries.get(key)?.callKeys.some((callKey) => expanded.has(callKey))) return;
      toggle(key);
    },
  });
}
