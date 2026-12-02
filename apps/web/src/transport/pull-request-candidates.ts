import type { PullRequestCandidatesRequest, PullRequestLabelCandidatesResult, PullRequestReviewerCandidatesResult } from "@mcode/contracts/pull-requests";
import { getTransport } from "./index";

/** The two reads behind the Summary's request-review and label menus. */
export interface PullRequestCandidateTransport {
  /** Load the first users and teams of a repository that can be asked to review. */
  reviewerCandidates(request: PullRequestCandidatesRequest): Promise<PullRequestReviewerCandidatesResult>;
  /** Load the first labels of a repository. */
  labelCandidates(request: PullRequestCandidatesRequest): Promise<PullRequestLabelCandidatesResult>;
}

/** Create the candidate reads over the active Mcode connection. */
export function getPullRequestCandidateTransport(): PullRequestCandidateTransport {
  const transport = getTransport();
  return {
    reviewerCandidates: (request) => transport.getPullRequestReviewerCandidates(request),
    labelCandidates: (request) => transport.getPullRequestLabelCandidates(request),
  };
}
