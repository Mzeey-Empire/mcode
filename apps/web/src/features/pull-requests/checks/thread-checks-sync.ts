import type { Thread } from "@mcode/contracts/models/thread";
import type { ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useConnectionStore } from "@/stores/connectionStore";
import { getTransport } from "@/transport";
import { paintedChecksFor } from "./link-checks";

function isPollable(link: ThreadPullRequest): boolean {
  return link.linkVersion != null && (link.state === "open" || link.state === "draft");
}

function attemptKey(threadId: string, link: ThreadPullRequest): string {
  return JSON.stringify([threadId, link.number, link.linkVersion]);
}

/**
 * Loads every link's checks for threads that have none yet, and again for all threads after a reconnect.
 *
 * Pushes alone are not enough: the server broadcasts only when a link's checks change, so a client that
 * loaded late, missed pushes while offline, or saw a link appear after its first poll would paint nothing
 * until the next change. One `github.checkStatus` read per thread returns every link at once.
 *
 * A link is requested once per generation per connection. A link the server answers with nothing
 * (merged, or no repository resolved) is not asked for again until the next reconnect.
 *
 * @returns A function that stops the sync.
 */
export function startThreadChecksSync(): () => void {
  const attempted = new Set<string>();
  const queued = new Set<string>();
  let draining = false;
  let stopped = false;

  const needsRead = (thread: Thread): boolean => {
    const { linkChecks } = useWorkspaceStore.getState();
    return thread.pull_requests.some((link) =>
      isPollable(link)
      && !attempted.has(attemptKey(thread.id, link))
      && paintedChecksFor(linkChecks, thread.id, link) === null);
  };

  const drain = async (): Promise<void> => {
    if (draining) return;
    draining = true;
    try {
      while (!stopped) {
        const threadId = queued.values().next().value;
        if (threadId === undefined) return;
        queued.delete(threadId);
        const thread = useWorkspaceStore.getState().threads.find((candidate) => candidate.id === threadId);
        if (!thread) continue;
        for (const link of thread.pull_requests) attempted.add(attemptKey(threadId, link));
        try {
          useWorkspaceStore.getState().applyThreadChecks(await getTransport().checkStatus(threadId));
        } catch (error) {
          console.warn("Failed to load pull request checks", error);
        }
      }
    } finally {
      draining = false;
    }
  };

  const enqueue = (thread: Thread): void => {
    queued.add(thread.id);
    void drain();
  };

  const scan = (): void => {
    for (const thread of useWorkspaceStore.getState().threads) {
      if (needsRead(thread)) enqueue(thread);
    }
  };

  const unsubscribeStore = useWorkspaceStore.subscribe((state, previous) => {
    if (state.threads !== previous.threads || state.linkChecks !== previous.linkChecks) scan();
  });
  const unsubscribeConnection = useConnectionStore.subscribe((state, previous) => {
    if (state.status !== "connected" || previous.status === "connected") return;
    // Pushes sent while disconnected are gone, so every thread with a live link reads again.
    attempted.clear();
    for (const thread of useWorkspaceStore.getState().threads) {
      if (thread.pull_requests.some(isPollable)) enqueue(thread);
    }
  });
  scan();

  return () => {
    stopped = true;
    queued.clear();
    unsubscribeStore();
    unsubscribeConnection();
  };
}
