import type { PullRequestResolveResult } from "@mcode/contracts/pull-requests";
import { create } from "zustand";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { getTransport } from "@/transport";
import {
  getPullRequestResolveTransport,
  type PullRequestResolveTransport,
} from "@/transport/pull-request-resolve";
import type { PullRequestKnownHead } from "../surfaces/pull-request-known-head";
import { parsePullRequestTabEntryId } from "./pull-request-tab-id";

/** How the identity lookup behind one PR tab stands. */
export type PullRequestResolution =
  | { readonly status: "resolving" }
  | { readonly status: "resolved"; readonly known: PullRequestKnownHead }
  | { readonly status: "failed"; readonly message: string };

/**
 * How the list tab's own read stands. It is separate from every PR tab: a list that cannot refresh still shows
 * the links the thread holds, and a PR tab that cannot load never touches the list.
 */
export interface PullRequestListLoad {
  readonly status: "loading" | "ready" | "failed";
  /** When the list last read successfully; null until the first read lands. */
  readonly refreshedAt: number | null;
}

/** State owned by the right panel's Pull requests tool. */
export interface PullRequestPanelStoreState {
  /** Identity lookups by tab id, shared by every thread that opens the same pull request. */
  readonly resolutions: Readonly<Record<string, PullRequestResolution>>;
  /** The list tab's read by thread id. */
  readonly lists: Readonly<Record<string, PullRequestListLoad>>;
  /**
   * Look up the full identity behind a tab id. A lookup that is running or has succeeded is left alone; a failed
   * one runs again, so Retry and a reopened tab both reach the server.
   */
  resolve: (entryId: string, transport?: PullRequestResolveTransport) => Promise<void>;
  /** Read every link's checks for one thread, keeping the rows the thread already holds if the read fails. */
  loadList: (threadId: string) => Promise<void>;
}

const RESOLVE_FAILED_MESSAGE = "This pull request could not be found.";

function resolutionFrom(result: PullRequestResolveResult): PullRequestResolution {
  if (!result.ok) return { status: "failed", message: result.error.message || RESOLVE_FAILED_MESSAGE };
  const { identity, url, title, state, readiness, author } = result;
  return { status: "resolved", known: { identity, url, title, state, readiness, author } };
}

/** The panel's resolved identities and per-thread list reads. */
export const usePullRequestPanelStore = create<PullRequestPanelStoreState>((set, get) => ({
  resolutions: {},
  lists: {},

  resolve: async (entryId, transport = getPullRequestResolveTransport()) => {
    const current = get().resolutions[entryId];
    if (current?.status === "resolving" || current?.status === "resolved") return;
    const target = parsePullRequestTabEntryId(entryId);
    if (!target) {
      set((state) => ({
        resolutions: { ...state.resolutions, [entryId]: { status: "failed", message: RESOLVE_FAILED_MESSAGE } },
      }));
      return;
    }
    set((state) => ({ resolutions: { ...state.resolutions, [entryId]: { status: "resolving" } } }));
    let next: PullRequestResolution;
    try {
      next = resolutionFrom(
        await transport.resolve({ operationId: crypto.randomUUID(), provider: "github", ...target }),
      );
    } catch (error) {
      next = { status: "failed", message: error instanceof Error ? error.message : RESOLVE_FAILED_MESSAGE };
    }
    set((state) => ({ resolutions: { ...state.resolutions, [entryId]: next } }));
  },

  loadList: async (threadId) => {
    const refreshedAt = get().lists[threadId]?.refreshedAt ?? null;
    // Rows that were read before stay on screen while the next read runs; only a first read shows Loading.
    set((state) => ({
      lists: { ...state.lists, [threadId]: { status: refreshedAt === null ? "loading" : "ready", refreshedAt } },
    }));
    try {
      useWorkspaceStore.getState().applyThreadChecks(await getTransport().checkStatus(threadId, true));
      set((state) => ({ lists: { ...state.lists, [threadId]: { status: "ready", refreshedAt: Date.now() } } }));
    } catch {
      set((state) => ({
        lists: { ...state.lists, [threadId]: { status: "failed", refreshedAt: state.lists[threadId]?.refreshedAt ?? null } },
      }));
    }
  },
}));
