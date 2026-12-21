import { SubagentRosterService } from "../collaboration/subagent-roster-service.js";

/** Build the roster with its protected persistence owner. */
export function createAgentRoster(...inputs: ConstructorParameters<typeof SubagentRosterService>): SubagentRosterService {
  return new SubagentRosterService(...inputs);
}
