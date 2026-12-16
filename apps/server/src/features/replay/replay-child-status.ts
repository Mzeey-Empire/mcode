import type { SubagentStatus } from "@mcode/contracts/models/subagent-roster";
import type { CanonicalChildActivity } from "../agents/canonical/canonical-child-roster.js";
import { canonicalChildStatus } from "../agents/collaboration/subagent-roster-projection.js";

/** Recorded children have no live startup work before their first recorded turn. */
export function replayChildStatus(row: CanonicalChildActivity): SubagentStatus {
  return row.latestTurnStatus === null ? "finished" : canonicalChildStatus(row);
}
