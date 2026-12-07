import type { PullRequestDetail, PullRequestIdentity, PullRequestMutationExpected } from "@mcode/contracts/pull-requests";
import { useEffect, useMemo, useState } from "react";
import { getPullRequestTransport, type PullRequestTransport } from "@/transport/pull-requests";
import { buildPullRequestMutationExpected } from "../surfaces/PullRequestMutationError";

/** What the bar knows of the snapshot a stack merge must confirm. */
export interface StackTargetExpected {
  /** The confirmed snapshot of the pull request the merge is asked for, or null until it is read. */
  readonly expected: PullRequestMutationExpected | null;
  /** The target's detail could not be read, so the merge cannot be confirmed against it. */
  readonly unavailable: boolean;
}

interface Read {
  readonly key: string;
  readonly expected: PullRequestMutationExpected | null;
}

async function readExpected(identity: PullRequestIdentity, transport: PullRequestTransport | undefined): Promise<PullRequestMutationExpected | null> {
  try {
    const reader = transport ?? getPullRequestTransport();
    const result = await reader.get({ operationId: crypto.randomUUID(), identity, resource: "detail" });
    if (!result.ok || result.resource !== "detail") return null;
    const { item } = result;
    return buildPullRequestMutationExpected(item.providerNodeId, item.state, item.readiness, item.base.oid, item.head.oid);
  } catch {
    // A read that fails leaves the merge unconfirmable, which the bar reports as `unavailable`.
    return null;
  }
}

/**
 * The snapshot a stack merge confirms for its target, the highest pull request it takes. GitHub merges up to and
 * including the target, so the server checks the target's own head against what the viewer saw. When the target
 * is the pull request on screen its detail already holds that; a higher one is read once per refresh of this
 * pull request, because merging a lower pull request moves the ones above it.
 */
export function useStackTargetExpected(
  detail: PullRequestDetail,
  target: number | null,
  transport: PullRequestTransport | undefined,
): StackTargetExpected {
  const { provider, repositoryNodeId, owner, repository, number } = detail.identity;
  const onScreen = target === null || target === number;
  const own = useMemo(
    () => buildPullRequestMutationExpected(detail.providerNodeId, detail.state, detail.readiness, detail.base.oid, detail.head.oid),
    [detail.providerNodeId, detail.state, detail.readiness, detail.base.oid, detail.head.oid],
  );
  const key = `${owner}/${repository}#${target}@${detail.updatedAt}`;
  const [read, setRead] = useState<Read | null>(null);
  useEffect(() => {
    if (onScreen || target === null) return;
    let current = true;
    void readExpected({ provider, repositoryNodeId, owner, repository, number: target }, transport).then((expected) => {
      if (current) setRead({ key, expected });
    });
    return () => {
      current = false;
    };
  }, [key, onScreen, owner, provider, repository, repositoryNodeId, target, transport]);
  if (onScreen) return { expected: own, unavailable: false };
  const settled = read?.key === key ? read : null;
  return { expected: settled?.expected ?? null, unavailable: settled !== null && settled.expected === null };
}
