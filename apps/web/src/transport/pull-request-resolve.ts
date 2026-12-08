import type { PullRequestResolveRequest, PullRequestResolveResult } from "@mcode/contracts/pull-requests";
import { getTransport } from "./index";

/** Read-only lookup that turns an owner, repository, and number into a full pull request identity. */
export interface PullRequestResolveTransport {
  resolve(request: PullRequestResolveRequest): Promise<PullRequestResolveResult>;
}

/** Create the resolve transport over the active Mcode connection. */
export function getPullRequestResolveTransport(): PullRequestResolveTransport {
  const transport = getTransport();
  return { resolve: (request) => transport.resolvePullRequest(request) };
}
