import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { openRightPanelTab, showRightPanelAdaptive } from "@/lib/right-panel-layout";
import { useDiffStore } from "@/stores/diffStore";
import { useUiStore } from "@/stores/uiStore";
import { pullRequestTabEntryId } from "./pull-request-tab-id";

/**
 * Shows the thread, so the panel that opens is the one the person sees. A sidebar chip belongs to its own
 * thread, which is not always the open one, and can be clicked while the Pull requests page hides every thread.
 * @returns the thread's workspace id, or null when the thread is unknown.
 */
export function activateThread(threadId: string): string | null {
  const workspace = useWorkspaceStore.getState();
  const thread = workspace.threads.find((candidate) => candidate.id === threadId);
  if (!thread) return null;
  if (workspace.activeThreadId !== threadId) {
    workspace.setActiveWorkspace(thread.workspace_id);
    workspace.setActiveThread(threadId);
  }
  useUiStore.getState().setPrimarySurface("chat");
  return thread.workspace_id;
}

/**
 * Opens one pull request's tab in the thread's right panel, showing the panel and its Pull requests tool when
 * they are hidden. A pull request that already has a tab is focused, not opened twice.
 * @returns false when the thread is unknown, so the caller can open the link elsewhere.
 */
export function openPullRequestTabInPanel(threadId: string, repository: string, number: number): boolean {
  const workspaceId = activateThread(threadId);
  if (workspaceId === null) return false;
  showRightPanelAdaptive(workspaceId, threadId);
  useDiffStore.getState().openPullRequestTab(workspaceId, threadId, pullRequestTabEntryId(repository, number));
  return true;
}

/**
 * Opens the thread's list of linked pull requests in its right panel.
 * @returns false when the thread is unknown.
 */
export function openPullRequestListInPanel(threadId: string): boolean {
  const workspaceId = activateThread(threadId);
  if (workspaceId === null) return false;
  openRightPanelTab(workspaceId, threadId, "pull-requests");
  return true;
}
