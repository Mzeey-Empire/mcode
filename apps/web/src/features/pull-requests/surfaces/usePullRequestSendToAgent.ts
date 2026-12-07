import type { PullRequestConversationItem, PullRequestIdentity } from "@mcode/contracts/pull-requests";
import { useMemo } from "react";
import { useComposerDraftStore } from "@/stores/composerDraftStore";
import { formatPullRequestCommentForAgent } from "../lib/pull-request-comment-agent-text";
import type { PullRequestDetailPlacement } from "./PullRequestDetailToolbar";

/** Appends one comment or thread to the agent's message draft. */
export type SendCommentToAgent = (item: PullRequestConversationItem) => void;

/**
 * Send to agent for the pull request panel beside a thread. It appends the quoted comment to that thread's
 * existing draft and sends nothing. The Pull requests screen has no thread to write to, so it gets none and
 * keeps the Review task instead.
 */
export function usePullRequestSendToAgent(
  placement: PullRequestDetailPlacement | undefined,
  threadId: string | null | undefined,
  identity: PullRequestIdentity,
): SendCommentToAgent | undefined {
  const { owner, repository, number } = identity;
  return useMemo(() => {
    if (placement !== "panel" || !threadId) return undefined;
    return (item) => {
      const text = formatPullRequestCommentForAgent(item, { owner, repository, number });
      useComposerDraftStore.getState().appendToComposer(threadId, text);
    };
  }, [placement, threadId, owner, repository, number]);
}
