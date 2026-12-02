import type { PullRequestStacksRequest, PullRequestStacksResult } from "@mcode/contracts/pull-requests";
import { getTransport } from "./index";

/** Read-only lookup of the GitHub stack each pull request belongs to. */
export interface PullRequestStacksTransport {
  read(request: PullRequestStacksRequest): Promise<PullRequestStacksResult>;
}

/** Create the stacks transport over the active Mcode connection. */
export function getPullRequestStacksTransport(): PullRequestStacksTransport {
  const transport = getTransport();
  return { read: (request) => transport.readPullRequestStacks(request) };
}
