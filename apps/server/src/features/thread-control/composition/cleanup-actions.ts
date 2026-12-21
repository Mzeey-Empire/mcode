import { WorkspaceEnvironmentService } from "../../projects/environment/workspace-environment-service.js";
import { CleanupActionRunner } from "../cleanup/cleanup-action-runner.js";

/** Build the passive cleanup runner from the project's ready command environment. */
export function createCleanupActions(environment: Pick<WorkspaceEnvironmentService, "resolveCleanupCommands">) {
  return new CleanupActionRunner(environment);
}
