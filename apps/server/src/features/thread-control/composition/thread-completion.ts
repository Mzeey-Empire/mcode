import { ThreadCompletionService } from "../lifecycle/thread-completion-service.js";

type CompletionDependencies = ConstructorParameters<typeof ThreadCompletionService>;

/** Build completion once after settings and teardown are ready, without starting reconciliation. */
export function createThreadCompletion(inputs: {
  threads: CompletionDependencies[0];
  agents: CompletionDependencies[1];
  approvals: CompletionDependencies[2];
  teardown: CompletionDependencies[3];
  reservations: CompletionDependencies[4];
  settings: CompletionDependencies[5];
  clock?: CompletionDependencies[6];
  cleanup: CompletionDependencies[7];
  holds: CompletionDependencies[8];
  runner: CompletionDependencies[9];
}): ThreadCompletionService {
  return new ThreadCompletionService(
    inputs.threads, inputs.agents, inputs.approvals, inputs.teardown,
    inputs.reservations, inputs.settings, inputs.clock, inputs.cleanup,
    inputs.holds, inputs.runner,
  );
}
