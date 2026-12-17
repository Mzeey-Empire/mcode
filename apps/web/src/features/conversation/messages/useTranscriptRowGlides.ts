import { useRef } from "react";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { useBlockGlides } from "../narrative/useBlockGlides";
import type { MessageListData } from "./useMessageListData";

/**
 * The rows of one render that may fade in. The live row takes a new key whenever commentary lands, but it replaces
 * the row the reader is already watching, so it stays opaque. Rows that arrive together, as when a replay or a
 * settling turn catches up, would all fade from nothing at once and wash out the work in view, so they appear
 * in place. A lone new row still glides, so the eye follows what was added.
 */
function glidingRows(entering: readonly string[], types: ReadonlyMap<string, string>, liveRowWasShown: boolean): readonly string[] {
  const added = entering.filter((key) => !(liveRowWasShown && types.get(key) === "live-work-fold"));
  return added.length > 1 ? [] : added;
}

/** History loads and reduced motion never enqueue transcript entrances. */
export function useTranscriptRowGlides(items: readonly { key: string; type: string }[], data: MessageListData) {
  const reducedMotion = usePrefersReducedMotion();
  const enabled = data.isAgentRunning && !reducedMotion && !data.loading && !data.isLoadingMore && !data.isLoadingNewer;
  const liveRowShown = useRef(false);
  const liveRowWasShown = liveRowShown.current;
  liveRowShown.current = items.some((item) => item.type === "live-work-fold");
  const types = new Map(items.map((item) => [item.key, item.type]));
  const pending = useBlockGlides(items.map((item) => item.key), enabled, (entering) => glidingRows(entering, types, liveRowWasShown));
  return { pending, reducedMotion };
}
