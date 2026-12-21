import type { BoundaryRunner } from "@mcode/shared/effect";
import type { Scope } from "effect";

import type { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { type TerminalBackend } from "../../terminal/backends/terminal-backend.js";
import { ProjectActionService, type ProjectActionClock, type ProjectActionRunIdFactory } from "../environment/project-action-service.js";
import { ProjectActionRunRepo } from "../environment/persistence/project-action-run-repo.js";
import { WorkspaceEnvironmentService } from "../environment/workspace-environment-service.js";

/** Build passive Project Action orchestration without opening terminals or starting port monitors. */
export function createProjectActions(inputs: {
  runs: ProjectActionRunRepo;
  environment: WorkspaceEnvironmentService;
  threads: ThreadRepo;
  terminal: TerminalBackend;
  now: ProjectActionClock;
  createRunId: ProjectActionRunIdFactory;
  monitors: Scope.Scope | undefined;
  runner: BoundaryRunner<never>;
}) {
  return new ProjectActionService(
    inputs.runs, inputs.environment, inputs.threads, inputs.terminal,
    inputs.now, inputs.createRunId, inputs.monitors, inputs.runner,
  );
}
