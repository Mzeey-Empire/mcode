import type { PullRequestActor } from "@mcode/contracts/pull-requests";
import { create } from "zustand";
import { getPullRequestResolveTransport, type PullRequestResolveTransport } from "@/transport/pull-request-resolve";
import type { PullRequestUrlTarget } from "../pull-request-url";
import { lifecycleOfRead, pullRequestCacheKey, type PullRequestTokenState } from "./pull-request-token-model";

/**
 * How long a read of a pull request's card stays in the cache, failures included. Inference: the card is a
 * glance, so five minutes keeps it fresh enough without a read on every hover.
 */
export const PULL_REQUEST_METADATA_TTL_MS = 5 * 60_000;

/** What the hover card shows beyond what a token already knows. */
export interface PullRequestMetadata {
  readonly title: string;
  readonly state: PullRequestTokenState;
  readonly author: PullRequestActor | null;
  /** ISO timestamp the pull request was opened. */
  readonly openedAt: string;
}

/** One pull request's read: running, answered, or refused. A refused read is kept so a hover does not retry it. */
export type PullRequestMetadataEntry =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly readAt: number; readonly metadata: PullRequestMetadata }
  | { readonly status: "failed"; readonly readAt: number };

/** State of the hover card's metadata cache. */
export interface PullRequestMetadataStoreState {
  readonly entries: Readonly<Record<string, PullRequestMetadataEntry>>;
  /**
   * Reads the card's metadata through the identity lookup unless the cache already holds a read, running or
   * finished, that is younger than {@link PULL_REQUEST_METADATA_TTL_MS}. Only an opened card calls this, so
   * drawing a token never reads.
   */
  request: (target: PullRequestUrlTarget, transport?: PullRequestResolveTransport) => Promise<void>;
}

function isFresh(entry: PullRequestMetadataEntry | undefined): boolean {
  if (!entry) return false;
  return entry.status === "loading" || Date.now() - entry.readAt < PULL_REQUEST_METADATA_TTL_MS;
}

async function readEntry(target: PullRequestUrlTarget, transport: PullRequestResolveTransport): Promise<PullRequestMetadataEntry> {
  const [owner, repository] = target.repository.split("/");
  if (!owner || !repository) return { status: "failed", readAt: Date.now() };
  try {
    const result = await transport.resolve({ operationId: crypto.randomUUID(), provider: "github", owner, repository, number: target.number });
    if (!result.ok) return { status: "failed", readAt: Date.now() };
    const { title, author, openedAt } = result;
    return { status: "ready", readAt: Date.now(), metadata: { title, state: lifecycleOfRead(result), author, openedAt } };
  } catch {
    return { status: "failed", readAt: Date.now() };
  }
}

/** The hover card's metadata, by pull request. Separate from what a token draws, so opening a card never reflows the text around it. */
export const usePullRequestMetadataStore = create<PullRequestMetadataStoreState>((set, get) => ({
  entries: {},

  request: async (target, transport = getPullRequestResolveTransport()) => {
    const key = pullRequestCacheKey(target);
    if (isFresh(get().entries[key])) return;
    set((state) => ({ entries: { ...state.entries, [key]: { status: "loading" } } }));
    const entry = await readEntry(target, transport);
    set((state) => ({ entries: { ...state.entries, [key]: entry } }));
  },
}));

/** The cached read of one pull request's card, or undefined when none has been requested. */
export function usePullRequestMetadata(target: PullRequestUrlTarget): PullRequestMetadataEntry | undefined {
  const key = pullRequestCacheKey(target);
  return usePullRequestMetadataStore((state) => state.entries[key]);
}
