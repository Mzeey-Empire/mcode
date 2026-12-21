import { readVisibleBrowserNotePages } from "@/features/conversation/composer/draft/draft-browser-notes";
import { activePreviewNoteSnapshots } from "./previewNoteSnapshotsService";

export { PAGE_SNAPSHOT_DEBOUNCE_MS } from "./previewNoteSnapshotsService";

/** Restarts the wait and synchronously invalidates any redraw already in flight. */
export function schedulePageSnapshot(threadId: string, pageIdentity: string): void {
  activePreviewNoteSnapshots()?.schedule(threadId, pageIdentity);
}

/** Settles every visible page before Send, rejecting when a snapshot cannot be refreshed. */
export function flushPageSnapshots(threadId: string): Promise<void> {
  const snapshots = activePreviewNoteSnapshots();
  if (!snapshots) {
    if (readVisibleBrowserNotePages(threadId).every((page) => Boolean(page.snapshot))) return Promise.resolve();
    return Promise.reject(new Error("Preview note snapshots are not running"));
  }
  return snapshots.flush(threadId);
}
