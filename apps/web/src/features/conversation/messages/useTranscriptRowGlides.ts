import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { useBlockGlides } from "../narrative/useBlockGlides";
import type { MessageListData } from "./useMessageListData";

/** History loads and reduced motion never enqueue transcript entrances. */
export function useTranscriptRowGlides(items: readonly { key: string }[], data: MessageListData) {
  const reducedMotion = usePrefersReducedMotion();
  const enabled = data.isAgentRunning && !reducedMotion && !data.loading && !data.isLoadingMore && !data.isLoadingNewer;
  const pending = useBlockGlides(items.map((item) => item.key), enabled);
  return { pending, reducedMotion };
}
