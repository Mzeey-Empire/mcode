import type { PullRequestSummary } from "@mcode/contracts/pull-requests";
import { PullRequestCheckSummary, summaryFromState } from "../checks/PullRequestCheckSummary";

/**
 * The one place a pull request row renders its check result. The read model carries
 * only an aggregate state, so the shared summary draws an icon without a count.
 */
export function PullRequestRowChecks({
  checks,
  lifecycle,
}: {
  checks: PullRequestSummary["checks"];
  lifecycle: PullRequestSummary["state"];
}) {
  return <PullRequestCheckSummary summary={summaryFromState(checks.state)} lifecycle={lifecycle} />;
}
