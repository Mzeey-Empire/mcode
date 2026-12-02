import {
  deriveStacks,
  stackContaining,
  type PullRequestStack,
  type StackCandidate,
} from "@mcode/contracts/models/pull-request-stack";
import type { ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";
import type { PullRequestDetail } from "@mcode/contracts/pull-requests";
import { useMemo } from "react";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { usePullRequestStackMemberships } from "./pullRequestStackStore";

const NO_LINKS: readonly ThreadPullRequest[] = [];
const NO_THREAD = "";

function repositoryOf(detail: PullRequestDetail): string {
  return `${detail.identity.owner}/${detail.identity.repository}`;
}

function candidateOf(detail: PullRequestDetail): StackCandidate {
  const { head, base } = detail;
  return {
    number: detail.identity.number,
    repository: repositoryOf(detail),
    state: detail.state === "open" && detail.readiness === "draft" ? "draft" : detail.state,
    headRepository: head.owner && head.repository ? `${head.owner}/${head.repository}` : null,
    headBranch: head.name,
    baseBranch: base.name,
  };
}

/** A link that only carries what a stack read needs, standing for the pull request on screen. */
function ownLinkOf(detail: PullRequestDetail): ThreadPullRequest[] {
  if (detail.state !== "open") return [];
  return [{
    number: detail.identity.number,
    state: detail.readiness === "draft" ? "draft" : "open",
    title: null,
    url: null,
    repository: repositoryOf(detail),
  }];
}

/**
 * The stack the pull request on screen belongs to, or null when it stands alone. GitHub's membership wins; the
 * thread's other links fill in chains derived from branches. The screen has no thread, so there only GitHub's
 * membership can place the pull request. Reading a stack never creates a link.
 */
export function usePullRequestDetailStack(detail: PullRequestDetail | null, threadId: string | null): PullRequestStack | null {
  const threadLinks = useWorkspaceStore((state) =>
    threadId ? state.threads.find((thread) => thread.id === threadId)?.pull_requests : undefined,
  ) ?? NO_LINKS;
  const fromThread = usePullRequestStackMemberships(threadId ?? NO_THREAD, threadId ? threadLinks : NO_LINKS);
  const ownLinks = useMemo(() => (detail ? ownLinkOf(detail) : NO_LINKS), [detail]);
  // The pull request's own updatedAt moves when a lower pull request merges, which moves it up the stack.
  const fromOwn = usePullRequestStackMemberships(
    `pull-request:${detail ? `${repositoryOf(detail)}#${detail.identity.number}`.toLowerCase() : ""}`,
    ownLinks,
    detail?.updatedAt ?? "",
  );
  return useMemo(() => {
    if (!detail) return null;
    const own = candidateOf(detail);
    const repository = repositoryOf(detail).toLowerCase();
    const siblings = threadLinks.filter((link) => link.repository?.toLowerCase() === repository && link.number !== own.number);
    const memberships = new Map([...fromThread, ...fromOwn]);
    return stackContaining(deriveStacks([...siblings, own], memberships), own.number);
  }, [detail, fromOwn, fromThread, threadLinks]);
}
