import { useMemo } from "react";
import type { PullRequestError } from "@mcode/contracts/pull-requests";
import type { PullRequestTarget } from "@mcode/contracts/github";

import { getTransport } from "@/transport";
import { toPullRequestTarget, type PullRequestBranchTarget } from "./branch-target";
import { createTargetPageCache, useTargetPageList, type TargetPageList } from "./target-page-cache";

/** Which pull request list to page. */
export interface PullRequestTargetsRequest {
  readonly workspaceId: string;
  readonly query?: string;
}

interface PullRequestTargetsParams {
  readonly workspaceId: string;
  readonly query: string;
}

const pullRequestTargets = createTargetPageCache<PullRequestTargetsParams, PullRequestTarget, PullRequestBranchTarget, PullRequestError>({
  fetchPage: (params, cursor) =>
    getTransport().listPullRequestTargets({ workspaceId: params.workspaceId, query: params.query || undefined, cursor }),
  toItem: toPullRequestTarget,
  keyOf: (params) => JSON.stringify([params.workspaceId, params.query]),
  listOf: (params) => params.workspaceId,
  workspaceOf: (params) => params.workspaceId,
  keepsUnsubscribed: (params) => params.query === "",
  isStaleCursor: (error) => error.code === "stale_cursor",
});

/**
 * Pages `github.pullRequestTargets.list` (GitHub search) for one request. Pass null to subscribe to nothing. A
 * typed query should come through `useDebouncedQuery`; this hook fetches whatever it is given.
 */
export function usePullRequestTargets(
  request: PullRequestTargetsRequest | null,
): TargetPageList<PullRequestBranchTarget, PullRequestError> {
  const query = request?.query?.trim() ?? "";
  const workspaceId = request?.workspaceId;
  const params = useMemo<PullRequestTargetsParams | null>(
    () => (workspaceId === undefined ? null : { workspaceId, query }),
    [workspaceId, query],
  );
  return useTargetPageList(pullRequestTargets, params);
}

/** Refetches a workspace's unfiltered pull request list now if it is shown, else the next time it is. */
export function revalidatePullRequestTargets(workspaceId: string): void {
  pullRequestTargets.revalidate({ workspaceId, query: "" });
}

interface PullRequestLinkTargetsParams {
  readonly workspaceId: string;
  readonly query: string;
}

/** Link suggestions keep GitHub's state, so a row can show whether it is open, draft, merged, or closed. */
const pullRequestLinkTargets = createTargetPageCache<PullRequestLinkTargetsParams, PullRequestTarget, PullRequestTarget, PullRequestError>({
  fetchPage: (params, cursor) =>
    getTransport().listPullRequestTargets({
      workspaceId: params.workspaceId,
      query: params.query || undefined,
      // Linking is allowed in every state, so a merged or closed pull request can be linked after the fact.
      states: ["open", "closed", "merged"],
      cursor,
    }),
  toItem: (target) => target,
  keyOf: (params) => JSON.stringify([params.workspaceId, params.query]),
  listOf: (params) => params.workspaceId,
  workspaceOf: (params) => params.workspaceId,
  keepsUnsubscribed: (params) => params.query === "",
  isStaleCursor: (error) => error.code === "stale_cursor",
});

/**
 * Pages the workspace repository's pull requests of every state for the right panel's link field. Pass null to
 * subscribe to nothing. A typed query should come through `useDebouncedQuery`.
 */
export function usePullRequestLinkTargets(
  request: PullRequestTargetsRequest | null,
): TargetPageList<PullRequestTarget, PullRequestError> {
  const query = request?.query?.trim() ?? "";
  const workspaceId = request?.workspaceId;
  const params = useMemo<PullRequestLinkTargetsParams | null>(
    () => (workspaceId === undefined ? null : { workspaceId, query }),
    [workspaceId, query],
  );
  return useTargetPageList(pullRequestLinkTargets, params);
}
