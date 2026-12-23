import type { ThreadRecord } from "@/stores/thread-record";

/** Identifies one narration among the thread's reveals, so another narration never continues its progress. */
export function narrationRevealKey(segment: { id?: string; startedAt: number }): string {
  return `narration:${segment.id ?? segment.startedAt}`;
}

/**
 * Every key a text row of the thread can reveal under right now: the live answer's, each saved answer's (its
 * response key, or its message id when it has none), and each narration's. Text under these existed when the
 * thread was opened, so it shows whole; text under any other key began later.
 */
export function openResponseKeys(record: Pick<ThreadRecord, "messages" | "assistantResponseKeys" | "currentTurnResponseKey" | "currentTurnMessageId" | "thoughtSegments"> | undefined): string[] {
  if (!record) return [];
  return [
    record.currentTurnResponseKey,
    record.currentTurnMessageId,
    ...Object.entries(record.assistantResponseKeys).flat(),
    ...record.messages.map((message) => message.id),
    ...record.thoughtSegments.map(narrationRevealKey),
  ].filter((key) => key !== "");
}
