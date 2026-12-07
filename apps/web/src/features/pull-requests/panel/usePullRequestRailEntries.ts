import { useMemo } from "react";
import type { ThreadPullRequest, ThreadPullRequestState } from "@mcode/contracts/models/thread-pull-request";
import type { RailPullRequestEntry } from "@/components/panels/ActivityRail";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { isPullRequestTabInstance, type PullRequestTabInstance, type RightPanelTabInstance } from "@/stores/diffStore";
import { pullRequestVisualState } from "../surfaces/PullRequestIdentityLead";
import type { PullRequestKnownHead } from "../surfaces/pull-request-known-head";
import { pullRequestTabLabel } from "./pull-request-list-model";
import { linkTabEntryId, parsePullRequestTabEntryId, threadOwnRepository } from "./pull-request-tab-id";
import { usePullRequestPanelStore, type PullRequestResolution } from "./pullRequestPanelStore";

function railEntryFor(
  instance: PullRequestTabInstance,
  links: readonly ThreadPullRequest[],
  resolutions: Readonly<Record<string, PullRequestResolution>>,
  ownRepository: string | null,
): RailPullRequestEntry | null {
  const target = parsePullRequestTabEntryId(instance.entryId);
  if (!target) return null;
  const link = links.find((candidate) => linkTabEntryId(candidate) === instance.entryId);
  const resolution = resolutions[instance.entryId];
  const known = resolution?.status === "resolved" ? resolution.known : null;
  const label = pullRequestTabLabel({
    repository: `${target.owner}/${target.repository}`,
    number: target.number,
    title: known?.title ?? link?.title ?? null,
    ownRepository,
  });
  return { label, state: railState(known, link) };
}

function railState(known: PullRequestKnownHead | null, link: ThreadPullRequest | undefined): ThreadPullRequestState {
  if (known) return pullRequestVisualState(known.state, known.readiness);
  return link?.state ?? "unresolved";
}

function railEntriesFor(
  tabInstances: readonly RightPanelTabInstance[],
  links: readonly ThreadPullRequest[],
  resolutions: Readonly<Record<string, PullRequestResolution>>,
): ReadonlyMap<string, RailPullRequestEntry> {
  const ownRepository = threadOwnRepository(links);
  const entries = new Map<string, RailPullRequestEntry>();
  for (const instance of tabInstances.filter(isPullRequestTabInstance)) {
    const entry = railEntryFor(instance, links, resolutions, ownRepository);
    if (entry) entries.set(instance.entryId, entry);
  }
  return entries;
}

/**
 * Names the rail's pull request tabs: the title and state the thread's link already holds, replaced by the
 * looked-up ones once a tab has resolved. A tab nothing is known about is named by its repository and number.
 * Only a rail holding pull request tabs reads anything, so other threads pay nothing.
 */
export function usePullRequestRailEntries(
  threadId: string | null,
  tabInstances: readonly RightPanelTabInstance[],
): ReadonlyMap<string, RailPullRequestEntry> | undefined {
  const hasTabs = tabInstances.some(isPullRequestTabInstance);
  const links = useWorkspaceStore((state) =>
    hasTabs ? state.threads.find((thread) => thread.id === threadId)?.pull_requests : undefined,
  );
  const resolutions = usePullRequestPanelStore((state) => (hasTabs ? state.resolutions : undefined));
  return useMemo(
    () => (hasTabs ? railEntriesFor(tabInstances, links ?? [], resolutions ?? {}) : undefined),
    [hasTabs, links, resolutions, tabInstances],
  );
}
