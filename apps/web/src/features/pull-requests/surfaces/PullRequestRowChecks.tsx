import type { PullRequestSummary } from "@mcode/contracts/pull-requests";
import { PullRequestCheckSummary } from "../checks/PullRequestCheckSummary";

/**
 * The one place a pull request row renders its check result. The read model carries the
 * failing, running and passing counts, so a row shows the same icons and bare counts as the overview.
 */
export function PullRequestRowChecks({
  checks,
  lifecycle,
}: {
  checks: PullRequestSummary["checks"];
  lifecycle: PullRequestSummary["state"];
}) {
  return <PullRequestCheckSummary summary={checks} lifecycle={lifecycle} />;
}
