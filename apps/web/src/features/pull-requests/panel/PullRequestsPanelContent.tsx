import { isPullRequestTabInstance, type RightPanelTabInstance } from "@/stores/diffStore";
import { PullRequestsListPanel } from "./PullRequestsListPanel";
import { PullRequestTabPanel } from "./PullRequestTabPanel";

/**
 * The Pull requests tool's content: the list, or one pull request's tab. They share the "pull-requests" tool in
 * the rail, so the active instance id says which one to draw.
 */
export function PullRequestsPanelContent({
  activeTabId,
  tabInstances,
  workspaceId,
  threadId,
}: {
  readonly activeTabId: string | null;
  readonly tabInstances: readonly RightPanelTabInstance[];
  readonly workspaceId: string;
  readonly threadId: string | null;
}) {
  const active = tabInstances.find((instance) => instance.id === activeTabId);
  if (!active || !threadId) return null;
  if (isPullRequestTabInstance(active)) {
    return <PullRequestTabPanel key={`${threadId}:${active.entryId}`} workspaceId={workspaceId} threadId={threadId} entryId={active.entryId} />;
  }
  return active.type === "pull-requests" ? <PullRequestsListPanel key={threadId} workspaceId={workspaceId} threadId={threadId} /> : null;
}
