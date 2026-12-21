import { getTransport } from "@/transport";
import { useComposerDraftStore } from "@/stores/composerDraftStore";
import { flushPendingDraftWrites } from "@/lib/debounced-draft-storage";
import { draftSubmissions, type DraftSubmissionsControl, type DraftSubmissionReconciliation } from "@/transport/draftSubmissionsLayer";
import {
  freezeDraftSubmission,
  type FrozenDraftContent,
  reconcilePendingSubmissions,
  settleDraftSubmission,
} from "./draft-submission";

/** A Send that froze draft elements, settled once by its dispatch outcome. */
export interface DraftSubmissionHandle {
  readonly messageId: string;
  /** Settles after the Send resolved. */
  succeeded(): void;
  /**
   * Settles after the Send threw. The server may still have admitted the
   * message when only its response was lost, so the server confirms it.
   * When the server cannot be reached, the submission stays pending for
   * {@link reconcileOrphanedDraftSubmissions} to settle later.
   */
  failed(): Promise<void>;
  /** Returns every element at once for a Send that never reached the server, so none could hold it. */
  released(): void;
}

function settle(owner: DraftSubmissionsControl, threadId: string, messageId: string, outcome: "success" | "failure"): void {
  if (owner.closed) return;
  owner.settled(messageId);
  useComposerDraftStore.getState().updateNextMessage(
    threadId,
    (draft) => settleDraftSubmission(draft, messageId, outcome),
  );
  flushPendingDraftWrites();
}

/**
 * Asks the server which of these messages it admitted. The server waits for
 * any admission of the id still running, so
 * an absent message is proof the Send failed, never a race with its commit.
 */
async function confirmServerMessages(
  threadId: string,
  messageIds: readonly string[],
): Promise<ReadonlySet<string>> {
  const results = await Promise.all(messageIds.map(async (messageId) => {
    const { admitted } = await getTransport().confirmMessage(threadId, messageId);
    return admitted ? messageId : null;
  }));
  return new Set(results.filter((messageId): messageId is string => messageId !== null));
}

function reconciliation(owner: DraftSubmissionsControl, threadId: string): DraftSubmissionReconciliation {
  return {
    pending: () => (useComposerDraftStore.getState().drafts[threadId]?.submissions ?? []).map((submission) => submission.messageId),
    confirm: (ids) => confirmServerMessages(threadId, ids),
    settle: (id, admitted) => settle(owner, threadId, id, admitted ? "success" : "failure"),
    reconcile: (ids, found) => {
      useComposerDraftStore.getState().updateNextMessage(threadId, (draft) => reconcilePendingSubmissions(
        draft,
        (id) => !ids.includes(id),
        (id) => found.has(id),
      ));
      flushPendingDraftWrites();
    },
  };
}

/**
 * Freezes the Review and Files comments and Browser notes a Send carries. Returns null when the
 * Send carries none, so plain messages skip the draft entirely.
 */
export function beginDraftSubmission(
  threadId: string | undefined,
  content: FrozenDraftContent,
  messageId: string,
): DraftSubmissionHandle | null {
  const carriesNothing = content.diffComments.length === 0
    && content.fileComments.length === 0
    && content.browserNotePages.length === 0;
  if (!threadId || carriesNothing) return null;
  const owner = draftSubmissions();
  if (!owner.begin(messageId)) return null;
  useComposerDraftStore.getState().updateNextMessage(
    threadId,
    (draft) => freezeDraftSubmission(draft, messageId, content).draft,
  );
  flushPendingDraftWrites();
  return {
    messageId,
    succeeded: () => settle(owner, threadId, messageId, "success"),
    failed: () => owner.failed(reconciliation(owner, threadId), messageId),
    released: () => settle(owner, threadId, messageId, "failure"),
  };
}

/**
 * Settles submissions left pending by an earlier session. A thread holding
 * the message means it was admitted; otherwise every element returns.
 */
export async function reconcileOrphanedDraftSubmissions(threadId: string, attempt = 0): Promise<void> {
  const owner = draftSubmissions();
  return owner.reconcile(reconciliation(owner, threadId), attempt);
}

/** Opens a fresh composer scope; cleanup interrupts only this mount's reconciliation. */
export function watchOrphanedDraftSubmissions(threadId: string): () => void {
  const owner = draftSubmissions();
  return owner.watchComposer(reconciliation(owner, threadId));
}
