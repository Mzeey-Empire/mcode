import type {
  PullRequestCommitsRequest,
  PullRequestCommitsResult,
  PullRequestSetFileViewedRequest,
  PullRequestSetFileViewedResult,
  PullRequestViewedFilesRequest,
  PullRequestViewedFilesResult,
} from "@mcode/contracts/pull-requests";
import { getTransport } from "./index";

/** The Code tab's commit comparison and Viewed-state calls, kept apart from the inbox and mutation transports. */
export interface PullRequestCommitTransport {
  /** Load one page of the pull request's commits, newest first. */
  commits(request: PullRequestCommitsRequest): Promise<PullRequestCommitsResult>;
  /** Load one page of the paths the viewer has marked Viewed on GitHub. */
  viewedFiles(request: PullRequestViewedFilesRequest): Promise<PullRequestViewedFilesResult>;
  /** Mark one changed file Viewed or not Viewed on GitHub. */
  setFileViewed(request: PullRequestSetFileViewedRequest): Promise<PullRequestSetFileViewedResult>;
}

/** Create the commit and Viewed-state transport over the active Mcode connection. */
export function getPullRequestCommitTransport(): PullRequestCommitTransport {
  const transport = getTransport();
  return {
    commits: (request) => transport.getPullRequestCommits(request),
    viewedFiles: (request) => transport.getPullRequestViewedFiles(request),
    setFileViewed: (request) => transport.setPullRequestFileViewed(request),
  };
}
