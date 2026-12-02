import type { StackMemberships } from "@mcode/contracts/models/pull-request-stack";
import type { ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";
import { useEffect } from "react";
import { create } from "zustand";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { getPullRequestStacksTransport, type PullRequestStacksTransport } from "@/transport/pull-request-stacks";
import {
  indexStackMemberships,
  stackReadKey,
  stackReadRequest,
  stackReadTargets,
} from "./pull-request-stack-memberships";

/** What one thread last learned from GitHub about its pull requests' stacks. */
interface ThreadStacks {
  /** The pull requests the read asked about, so an unchanged set is not read again. */
  readonly key: string;
  readonly memberships: StackMemberships;
}

/** State of the stack memberships GitHub reports, by thread. */
export interface PullRequestStackStoreState {
  readonly byThread: Readonly<Record<string, ThreadStacks>>;
  /** The set each thread most recently asked about, so an answer for an older set is dropped on arrival. */
  readonly asked: Readonly<Record<string, string>>;
  /**
   * Read the stacks of the linked pull requests held under `scope`, a thread id or any other key. It reads again
   * only when the set of unmerged links or the caller's `version` changed, which includes a merge that moved a
   * link to merged. A failed read keeps what was known: the list then falls back to chains derived from
   * branches, never to a made-up membership.
   */
  load: (
    scope: string,
    links: readonly ThreadPullRequest[],
    transport?: PullRequestStacksTransport,
    version?: string,
  ) => Promise<void>;
}

const NO_MEMBERSHIPS: StackMemberships = new Map();

/** Ask GitHub, or return null when it could not answer, so the caller keeps what it knew. */
async function readMemberships(
  links: readonly ThreadPullRequest[],
  targets: ReturnType<typeof stackReadTargets>,
  transport: PullRequestStacksTransport | undefined,
): Promise<StackMemberships | null> {
  try {
    // Resolved here so a connection that is not ready counts as a read that failed, not as a crash.
    const result = await (transport ?? getPullRequestStacksTransport()).read(stackReadRequest(targets));
    return result.ok ? indexStackMemberships(links, result) : null;
  } catch {
    return null;
  }
}

/** The stack memberships GitHub reported for each thread's linked pull requests. */
export const usePullRequestStackStore = create<PullRequestStackStoreState>((set, get) => ({
  byThread: {},
  asked: {},

  load: async (threadId, links, transport, version = "") => {
    const targets = stackReadTargets(links);
    // A version stands for a change GitHub's answer can show though the asked-about set did not: a lower pull
    // request merging moves the others up the stack.
    const key = `${stackReadKey(targets)}@${version}`;
    if (get().byThread[threadId]?.key === key || get().asked[threadId] === key) return;
    if (targets.length === 0) {
      // Nothing open to ask about: settle at once, and mark the set as asked so an older answer still in flight is dropped.
      set((state) => ({
        asked: { ...state.asked, [threadId]: key },
        byThread: { ...state.byThread, [threadId]: { key, memberships: NO_MEMBERSHIPS } },
      }));
      return;
    }
    set((state) => ({ asked: { ...state.asked, [threadId]: key } }));
    const memberships = await readMemberships(links, targets, transport);
    if (get().asked[threadId] !== key) return;
    if (memberships === null) {
      // The previous memberships stay, and the next change of links asks again.
      set((state) => ({ asked: { ...state.asked, [threadId]: "" } }));
      return;
    }
    set((state) => ({ byThread: { ...state.byThread, [threadId]: { key, memberships } } }));
  },
}));

/**
 * GitHub's stack membership for a thread's linked pull requests, read once per change of the thread's open
 * links. Empty until the read lands and whenever GitHub puts none of them in a stack.
 */
export function usePullRequestStackMemberships(
  threadId: string,
  links: readonly ThreadPullRequest[],
  version = "",
): StackMemberships {
  useEffect(() => {
    // The store compares the asked-about set itself, so a refreshed list with the same open links reads nothing.
    void usePullRequestStackStore.getState().load(threadId, links, undefined, version);
  }, [threadId, links, version]);
  return usePullRequestStackStore((state) => state.byThread[threadId]?.memberships) ?? NO_MEMBERSHIPS;
}

const NO_LINKS: readonly ThreadPullRequest[] = [];

/** The thread's own links, for callers that hold only the thread id. */
export function useThreadStackMemberships(threadId: string): StackMemberships {
  const links = useWorkspaceStore((state) => state.threads.find((thread) => thread.id === threadId)?.pull_requests);
  return usePullRequestStackMemberships(threadId, links ?? NO_LINKS);
}
