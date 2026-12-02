import type { PullRequestDetail } from "@mcode/contracts/pull-requests";
import { useMemo, type ReactElement } from "react";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useDiffStore } from "@/stores/diffStore";
import { pullRequestTabEntryId } from "../panel/pull-request-tab-id";
import { openPullRequestOnScreen } from "../state/pull-request-screen";
import { usePullRequestDetailStack } from "../stacks/usePullRequestDetailStack";
import { PullRequestStackChip } from "./PullRequestStackChip";

const NO_TITLES: ReadonlyMap<number, string> = new Map();

/** Props for {@link PullRequestDetailStackChip}. */
export interface PullRequestDetailStackChipProps {
  readonly detail: PullRequestDetail | null;
  /** The thread whose right panel hosts the tab, or null on the Pull requests screen. */
  readonly threadId: string | null;
}

/**
 * The stack chip of the pull request on screen. A member opens in the place the user is already working: a tab
 * of the thread's right panel, or the Pull requests screen. Neither adds a link to the thread.
 */
export function PullRequestDetailStackChip({ detail, threadId }: PullRequestDetailStackChipProps): ReactElement | null {
  const stack = usePullRequestDetailStack(detail, threadId);
  const thread = useWorkspaceStore((state) => (threadId ? state.threads.find((entry) => entry.id === threadId) : undefined));
  const titles = useMemo(() => {
    const known = new Map<number, string>();
    for (const link of thread?.pull_requests ?? []) if (link.title) known.set(link.number, link.title);
    if (detail) known.set(detail.identity.number, detail.title);
    return known.size > 0 ? known : NO_TITLES;
  }, [detail, thread]);
  if (!detail || !stack) return null;
  const { identity } = detail;
  const open = (number: number): void => {
    if (thread) {
      const entryId = pullRequestTabEntryId(`${identity.owner}/${identity.repository}`, number);
      useDiffStore.getState().openPullRequestTab(thread.workspace_id, thread.id, entryId);
      return;
    }
    openPullRequestOnScreen({ ...identity, number });
  };
  return <PullRequestStackChip stack={stack} number={identity.number} titles={titles} onOpen={open} />;
}
